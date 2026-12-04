import assert from "node:assert/strict";
import { get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

async function readHtml(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    assert.ok(bytes <= 2 * 1024 * 1024, "events smoke response exceeded 2 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readEvents(origin, headers = {}) {
  const response = await new Promise((resolve, reject) => {
    // Undici fetch adds Sec-Fetch-Mode: cors. This probe uses the same
    // unsigned document request as the production curl measurement.
    get(new URL("/events", origin), { headers, signal: AbortSignal.timeout(10_000) }, resolve).once(
      "error",
      reject,
    );
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["x-two-renderer"], "kit");
  assert.match(response.headers["content-type"] ?? "", /^text\/html(?:;|$)/i);
  const html = await readHtml(response);
  // Avoid putting response bytes in an assertion failure.
  assert.ok(html.includes('id="events-heading"'), "events heading missing");
  return { headers: response.headers, html };
}

export async function expectEdgeHit(origin) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await readEvents(origin);
    assert.equal(Boolean(result.headers["set-cookie"]), false);
    assert.equal(result.headers["cache-control"], "private, no-store");
    if (result.headers["x-two-events-cache"] === "HIT") return result;
    await delay(250);
  }
  throw new Error("Warm signed-out /events did not return an edge hit");
}

if (import.meta.main) {
  const origin = "https://togetherweown.com";
  const mode = process.argv[2] ?? "enabled";
  assert.ok(["enabled", "disabled"].includes(mode));
  if (mode === "enabled") await expectEdgeHit(origin);
  const { headers } = await readEvents(
    origin,
    mode === "enabled" ? { cookie: "events_cache_probe=1" } : {},
  );
  assert.equal(headers["x-two-events-cache"], undefined);
  console.log(`/events cache smoke passed (${mode})`);
}
