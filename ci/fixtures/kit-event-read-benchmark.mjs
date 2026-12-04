import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import postgres from "postgres";
import { isLoopbackHostname } from "../../lib/loopback-hosts.mjs";
import { withWorkerCleanup } from "./kit-worker-lifecycle.mjs";

const eventKey = "01J0000000000000000000B001";
const eventTitle = "Synthetic benchmark event";
const eventPath = `/e/${eventKey}`;
const clientIp = "192.0.2.166";
const injectedRttsMs = [0, 16];
const trials = 3;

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
      host: database.hostname.replace(/^\[|\]$/g, ""),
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
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function sample(origin, meter, trial, phase, injectedRttMs) {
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
    responseHeadersMs,
    elapsedMs,
    sqlStatements,
    dbConnections: meter.totals.connections - before.connections,
  };
}

function summarize(samples, phase) {
  const [low, high] = injectedRttsMs.map((rtt) =>
    samples.filter((row) => row.phase === phase && row.injectedRttMs === rtt),
  );
  assert.equal(low.length, trials);
  assert.equal(high.length, trials);
  const fastest = (rows) => rows.reduce((a, b) => (a.elapsedMs <= b.elapsedMs ? a : b));
  const [lowMin, highMin] = [fastest(low), fastest(high)];
  assert.equal(lowMin.sqlStatements, highMin.sqlStatements, `${phase}: incomparable SQL work`);
  assert.equal(lowMin.dbConnections, highMin.dbConnections, `${phase}: incomparable connections`);
  const estimatedDbRoundTrips =
    (highMin.elapsedMs - lowMin.elapsedMs) / (highMin.injectedRttMs - lowMin.injectedRttMs);
  if (phase === "cold")
    assert.ok(estimatedDbRoundTrips > 0, "added DB latency must register on cold reads");
  return { sqlStatements: lowMin.sqlStatements, estimatedDbRoundTrips, lowMin, highMin };
}

export async function benchmarkKitEventRead({ databaseUrl, startKit, waitForKit, stopKit }) {
  const database = new URL(databaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(database.protocol), "expected PostgreSQL");
  assert.ok(isLoopbackHostname(database.hostname), "expected disposable loopback PostgreSQL");
  assert.ok(
    !database.searchParams.has("host") && !database.searchParams.has("port"),
    "fixture database URL must use a single loopback authority",
  );
  database.port ||= "5432";
  // The meter reads plaintext protocol headers only on the disposable loopback link.
  database.searchParams.set("sslmode", "disable");
  const sql = postgres(database.href, { max: 1, connect_timeout: 5 });
  const samples = [];
  let seeded = false;
  try {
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
                  samples.push(await sample(kit.origin, meter, trial, phase, rttMs));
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
  } finally {
    try {
      if (seeded) {
        await sql`delete from events where event_key = ${eventKey}`;
        await sql`delete from web_throttle_hits where bucket = ${`events-read:${clientIp}`}`;
      }
    } finally {
      await sql.end({ timeout: 1 });
    }
  }
  return {
    version: 1,
    renderer: "kit",
    route: "/e/:key",
    viewer: "anonymous",
    injectedRttsMs,
    cold: summarize(samples, "cold"),
    warm: summarize(samples, "warm"),
    samples,
  };
}
