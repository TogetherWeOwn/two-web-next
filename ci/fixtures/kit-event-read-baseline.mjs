import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import postgres from "postgres";
import { isLoopbackHostname } from "../../lib/loopback-hosts.mjs";

const eventKey = "01J0000000000000000000B001";
const eventTitle = "Synthetic Kit Event Read Baseline";
const path = `/e/${eventKey}`;
const pairs = 3;
const addedRttMs = 16;

// PostgreSQL's backend sends one CommandComplete per executed SQL statement,
// including transaction control. Parse frame boundaries, not TCP chunks, and
// keep only counters. The fixture URL forces plaintext on loopback.
export function countBackendFrames(stats) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let remaining = 0;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining > 0) {
        const skipped = Math.min(remaining, chunk.length - offset);
        remaining -= skipped;
        offset += skipped;
        continue;
      }
      const read = chunk.copy(header, headerBytes, offset, offset + 5 - headerBytes);
      headerBytes += read;
      offset += read;
      if (headerBytes < 5) continue;
      remaining = header.readUInt32BE(1) - 4;
      if (remaining < 0 || remaining > 16 * 1024 * 1024) return false;
      if (header[0] === "C".charCodeAt(0)) stats.sqlStatements++; // CommandComplete
      if (header[0] === "E".charCodeAt(0)) stats.pgErrors++; // ErrorResponse
      headerBytes = 0;
    }
    return true;
  };
}

async function openProxy(target, delayMs) {
  const sockets = new Set();
  const stats = { sqlStatements: 0, pgErrors: 0, badFrames: 0, transportErrors: 0 };
  const server = createServer((client) => {
    const backend = createConnection({
      host: target.hostname.replace(/^\[|\]$/g, ""),
      port: Number(target.port || 5432),
    });
    const timers = new Set();
    const count = countBackendFrames(stats);
    sockets.add(client);
    client.setNoDelay(true);
    backend.setNoDelay(true);
    client.pipe(backend);
    backend.on("data", (chunk) => {
      if (!count(chunk)) {
        stats.badFrames++;
        client.destroy();
        return;
      }
      if (delayMs === 0) {
        client.write(chunk);
        return;
      }
      // Delay replies only. A complete DB exchange receives the full added
      // delay once, and pipelined replies receive it concurrently.
      const timer = setTimeout(() => {
        timers.delete(timer);
        client.write(chunk);
      }, delayMs);
      timers.add(timer);
    });
    client.on("error", () => backend.destroy());
    backend.on("error", () => {
      stats.transportErrors++;
      client.destroy();
    });
    client.once("close", () => {
      sockets.delete(client);
      for (const timer of timers) clearTimeout(timer);
      backend.destroy();
    });
    backend.once("close", () => client.destroy());
  });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(server.address().port);
  url.searchParams.set("sslmode", "disable");
  return {
    url: url.href,
    stats,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function readEvent(origin, stats, phase) {
  const before = { ...stats };
  const started = performance.now();
  const response = await fetch(`${origin}${path}`, {
    headers: { accept: "text/html" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  const responseHeadersMs = performance.now() - started;
  const html = await response.text();
  assert.equal(response.status, 200, `${phase}: seeded detail status`);
  assert.equal(response.headers.get("x-two-renderer"), "kit", `${phase}: native renderer`);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/);
  assert.ok(html.includes(eventTitle), `${phase}: seeded event title rendered`);
  assert.equal(stats.badFrames - before.badFrames, 0, `${phase}: PostgreSQL frames decoded`);
  assert.equal(stats.pgErrors - before.pgErrors, 0, `${phase}: PostgreSQL returned no errors`);
  assert.equal(stats.transportErrors - before.transportErrors, 0, `${phase}: PostgreSQL transport`);
  const sqlStatements = stats.sqlStatements - before.sqlStatements;
  if (phase === "cold") assert.ok(sqlStatements > 0, "cold read reached PostgreSQL");
  return { phase, sqlStatements, responseHeadersMs };
}

export async function recordEventReadBaseline({ databaseUrl, start, ready, stop }) {
  const target = new URL(databaseUrl);
  assert.ok(
    ["postgres:", "postgresql:"].includes(target.protocol) &&
      isLoopbackHostname(target.hostname) &&
      !target.search,
    "event-read baseline requires disposable loopback Postgres without URL overrides",
  );
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const sql = postgres(databaseUrl, { max: 1 });
  const samples = [];
  let seeded = false;
  try {
    await sql`insert into events (event_key, title, starts_at, ends_at, timezone, status, capacity, rsvp_open)
      values (${eventKey}, ${eventTitle}, '2099-01-01T18:00:00Z', '2099-01-01T20:00:00Z', 'UTC', 'published', 10, true)`;
    seeded = true;
    for (let pair = 1; pair <= pairs; pair++) {
      // Reverse the order every other pair to reduce runner warm-up bias.
      for (const injectedRttMs of pair % 2 === 1 ? [0, addedRttMs] : [addedRttMs, 0]) {
        const proxy = await openProxy(target, injectedRttMs);
        try {
          const instance = await start(`kit-event-baseline-${pair}-${injectedRttMs}`, proxy.url);
          try {
            await ready(instance);
            for (const phase of ["cold", "warm"]) {
              samples.push({
                pair,
                injectedRttMs,
                ...(await readEvent(instance.origin, proxy.stats, phase)),
              });
            }
          } finally {
            await stop(instance);
            assert.ok(instance.stopped, "event-read baseline Worker stopped");
          }
        } finally {
          await proxy.close();
        }
      }
    }
  } finally {
    try {
      if (seeded) await sql`delete from events where event_key = ${eventKey}`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  function estimatedDbRtts(phase) {
    const minimum = (rtt) =>
      Math.min(
        ...samples
          .filter((sample) => sample.phase === phase && sample.injectedRttMs === rtt)
          .map(({ responseHeadersMs }) => responseHeadersMs),
      );
    return (minimum(addedRttMs) - minimum(0)) / addedRttMs;
  }
  const receipt = {
    revision,
    renderer: "kit",
    path,
    estimatedDbRtts: { cold: estimatedDbRtts("cold"), warm: estimatedDbRtts("warm") },
    samples,
  };
  assert.ok(receipt.estimatedDbRtts.cold > 0, "added DB delay must register on cold reads");
  console.log(`KIT_EVENT_READ_BASELINE ${JSON.stringify(receipt)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Native Kit event read baseline\n\n\`\`\`json\n${JSON.stringify(receipt, null, 2)}\n\`\`\`\n`,
    );
  }
}
