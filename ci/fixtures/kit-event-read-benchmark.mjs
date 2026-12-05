import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import postgres from "postgres";
import { newEventKey } from "../../src/admin/validation-event-keys.ts";
import { withFixtureCleanup, withWorkerCleanup } from "./kit-worker-lifecycle.mjs";

const eventTitle = "Synthetic benchmark event";
const injectedRttsMs = [0, 16];
const trials = 3;
const calibrationQueries = 5;

export function benchmarkDatabase(raw, env = process.env) {
  const refusal =
    "event benchmark requires the CI Postgres service or a named disposable local fixture";
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(refusal);
  }
  assert.ok(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      !url.search &&
      !url.hash &&
      url.port &&
      url.port !== "0",
    refusal,
  );
  const hosted = env.GITHUB_ACTIONS === "true";
  const service =
    env.CI === "true" &&
    env.GITHUB_REPOSITORY === "TogetherWeOwn/two-web-next" &&
    env.GITHUB_JOB === "check" &&
    url.hostname === "localhost" &&
    url.port === "5432" &&
    url.username === "postgres" &&
    url.password === "ci" &&
    url.pathname === "/postgres";
  const local =
    url.hostname === "127.0.0.1" &&
    url.username === "kit_event_benchmark" &&
    url.password === "ci" &&
    url.pathname === "/kit_event_benchmark";
  assert.ok(hosted ? service : local, refusal);
  // The job container resolves this alias to its own disposable service.
  if (hosted) url.hostname = "postgres";
  // The meter reads plaintext frame headers on the isolated fixture link.
  url.searchParams.set("sslmode", "disable");
  return url;
}

// Count completed PG v3 frames across TCP chunk boundaries. Keep only the
// header and byte count so no SQL result or error payload survives a chunk.
export function countBackendFrames(totals) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let remaining = 0;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (headerBytes < header.length) {
        const read = chunk.copy(header, headerBytes, offset, offset + header.length - headerBytes);
        headerBytes += read;
        offset += read;
        if (headerBytes < header.length) break;
        remaining = header.readUInt32BE(1) - 4;
        assert.ok(remaining >= 0 && remaining <= 1024 * 1024, "invalid fixture PostgreSQL frame");
      }
      const read = Math.min(remaining, chunk.length - offset);
      remaining -= read;
      offset += read;
      if (remaining === 0) {
        if (header[0] === 0x43) totals.statements += 1; // CommandComplete
        if (header[0] === 0x45) totals.errors += 1; // ErrorResponse
        headerBytes = 0;
      }
    }
  };
}

function forward(source, destination, delayMs) {
  // Schedule chunks independently so a pipelined batch incurs one network
  // delay, even if its bytes arrive in multiple TCP chunks.
  const timers = new Set();
  function send(write) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!destination.destroyed) write();
    }, delayMs);
    timers.add(timer);
  }
  source.on("data", (chunk) => send(() => destination.write(chunk)));
  source.on("end", () => send(() => destination.end()));
  destination.once("close", () => {
    for (const timer of timers) clearTimeout(timer);
  });
}

async function openPostgresMeter(database, injectedRttMs) {
  const totals = { statements: 0, errors: 0, transportErrors: 0, connections: 0 };
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    totals.connections += 1;
    const upstream = connect({
      host: database.hostname,
      port: Number(database.port),
      allowHalfOpen: true,
    });
    const count = countBackendFrames(totals);
    upstream.on("data", (chunk) => {
      try {
        count(chunk);
      } catch (error) {
        upstream.destroy(error);
      }
    });
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    for (const [source, destination] of [
      [client, upstream],
      [upstream, client],
    ]) {
      sockets.add(source);
      source.once("close", () => sockets.delete(source));
      source.on("error", () => {
        totals.transportErrors += 1;
        destination.destroy();
      });
      if (injectedRttMs) forward(source, destination, injectedRttMs / 2);
      else source.pipe(destination);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL(database);
  url.hostname = "127.0.0.1";
  url.port = String(server.address().port);
  return {
    url: url.href,
    totals,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function verifyMeter(meter) {
  const sql = postgres(meter.url, { max: 1, connect_timeout: 5, fetch_types: false });
  try {
    // Two statements in a single simple-query exchange must count twice.
    await sql.unsafe("select 1; select 2").simple();
    assert.deepEqual(meter.totals, {
      statements: 2,
      errors: 0,
      transportErrors: 0,
      connections: 1,
    });
    // Measure the delay this level actually adds per exchange, so timer and
    // event-loop overhead on the delayed path does not skew the estimate.
    const start = performance.now();
    for (let query = 0; query < calibrationQueries; query += 1) await sql`select 1`;
    meter.calibratedRttMs = (performance.now() - start) / calibrationQueries;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function sample(origin, { eventPath, clientIp }, meter, trial, phase, injectedRttMs) {
  const before = { ...meter.totals };
  const start = performance.now();
  const response = await fetch(`${origin}${eventPath}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "text/html", "cf-connecting-ip": clientIp, "x-forwarded-for": clientIp },
  });
  const responseHeadersMs = performance.now() - start;
  const body = await response.text();
  const elapsedMs = performance.now() - start;
  assert.equal(response.status, 200, phase);
  assert.equal(response.headers.get("x-two-renderer"), "kit", phase);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/, phase);
  assert.ok(body.includes(eventTitle), `${phase}: missing seeded event`);
  assert.equal(meter.totals.errors - before.errors, 0, `${phase}: PostgreSQL errors`);
  assert.equal(
    meter.totals.transportErrors - before.transportErrors,
    0,
    `${phase}: PostgreSQL transport errors`,
  );
  const sqlStatements = meter.totals.statements - before.statements;
  if (phase === "cold") assert.ok(sqlStatements > 0, "cold Kit read must execute SQL");
  return {
    trial,
    phase,
    injectedRttMs,
    calibratedRttMs: meter.calibratedRttMs,
    responseHeadersMs,
    elapsedMs,
    sqlStatements,
    dbConnections: meter.totals.connections - before.connections,
  };
}

export function summarize(samples, phase) {
  const [low, high] = injectedRttsMs.map((rtt) =>
    samples.filter((row) => row.phase === phase && row.injectedRttMs === rtt),
  );
  assert.equal(low.length, trials);
  assert.equal(high.length, trials);
  const fastest = (rows) => rows.reduce((a, b) => (a.elapsedMs <= b.elapsedMs ? a : b));
  const [lowMin, highMin] = [fastest(low), fastest(high)];
  // Unequal DB work makes the latency difference meaningless, but the page
  // itself was correct, so report an inconclusive estimate instead of failing.
  const comparable =
    lowMin.sqlStatements === highMin.sqlStatements &&
    lowMin.dbConnections === highMin.dbConnections;
  if (!comparable) console.warn(`${phase}: fastest samples did different DB work`);
  const mean = (rows) => rows.reduce((sum, row) => sum + row.calibratedRttMs, 0) / rows.length;
  const calibratedRttDeltaMs = mean(high) - mean(low);
  const estimate = (highMin.elapsedMs - lowMin.elapsedMs) / calibratedRttDeltaMs;
  const noDbWork = comparable && lowMin.sqlStatements === 0 && lowMin.dbConnections === 0;
  const valid = comparable && calibratedRttDeltaMs > 0 && estimate > 0;
  const estimatedDbRoundTrips = noDbWork ? 0 : valid ? estimate : null;
  return {
    sqlStatements: lowMin.sqlStatements,
    dbConnections: lowMin.dbConnections,
    comparable,
    calibratedRttDeltaMs,
    estimatedDbRoundTrips,
    lowMin,
    highMin,
  };
}

export async function benchmarkKitEventRead({ databaseUrl, startKit, waitForKit, stopKit }) {
  const database = benchmarkDatabase(databaseUrl);
  const eventKey = newEventKey();
  // Each run gets a separate /64 from the IPv6 documentation prefix.
  const prefix = randomBytes(4);
  const subnet = `2001:db8:${prefix.readUInt16BE(0).toString(16)}:${prefix.readUInt16BE(2).toString(16)}::`;
  const request = { eventPath: `/e/${eventKey}`, clientIp: `${subnet}1` };
  const sql = postgres(database.href, { max: 1, connect_timeout: 5 });
  const samples = [];
  let seeded = false;
  await withFixtureCleanup(
    async () => {
      await sql`insert into events (event_key, title, game, starts_at, ends_at, timezone, status, capacity, rsvp_open)
      values (${eventKey}, ${eventTitle}, 'Synthetic Benchmark Game', now() + interval '1 day',
        now() + interval '1 day 2 hours', 'UTC', 'published', 20, true)`;
      seeded = true;
      for (let trial = 1; trial <= trials; trial += 1) {
        const levels = trial % 2 ? injectedRttsMs : [...injectedRttsMs].reverse();
        for (const rttMs of levels) {
          const meter = await openPostgresMeter(database, rttMs);
          await withWorkerCleanup(
            async () => {
              await verifyMeter(meter);
              const kit = await startKit(`kit-event-bench-${trial}-${rttMs}`, {
                DATABASE_URL: meter.url,
                DISCORD_GUILD_ID: "",
                KIT_PARITY_FIXTURE_EVENT_DETAIL: "true",
              });
              await withWorkerCleanup(
                async () => {
                  await waitForKit(kit);
                  for (const phase of ["cold", "warm"]) {
                    samples.push(await sample(kit.origin, request, meter, trial, phase, rttMs));
                  }
                },
                async () => {
                  await stopKit(kit);
                  assert.ok(kit.stopped, "benchmark Worker did not stop");
                },
              );
            },
            () => meter.close(),
          );
        }
      }
    },
    async () => {
      try {
        if (seeded) {
          await sql.begin(async (tx) => {
            await tx`delete from events where event_key = ${eventKey}`;
            await tx`delete from web_throttle_hits where bucket = ${`events-read:${subnet}/64`}`;
          });
        }
      } finally {
        await sql.end({ timeout: 1 });
      }
    },
    (error) => console.error("Event benchmark database cleanup failed", error),
  );
  return {
    version: 2,
    renderer: "kit",
    route: "/e/:key",
    viewer: "anonymous",
    roundTripScope: "fixture PostgreSQL protocol including startup and authentication",
    injectedRttsMs,
    cold: summarize(samples, "cold"),
    warm: summarize(samples, "warm"),
    samples,
  };
}
