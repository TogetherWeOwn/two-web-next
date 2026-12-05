import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

const [, , origin, purgeHash, purgeColos = ""] = process.argv;
assert.match(origin ?? "", /^https:\/\/ts-two-web-next-[a-z0-9]+-edge\.[a-z0-9-]+\.workers\.dev$/);
const addresses = await lookup(new URL(origin).hostname, { family: 4, all: true });
const [address] = addresses.map((entry) => entry.address).sort();
assert.ok(address);
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const cacheStatus = "x-two-about-cache";
const workerHeaders = { "cache-control": "no-cache" };

async function read(path = "/about", headers = {}, method = "GET") {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      origin + path,
      {
        method,
        agent,
        family: 4,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
        headers: { accept: "text/html", ...headers },
        signal: AbortSignal.timeout(10_000),
      },
      (stream) => {
        const ttfb = performance.now() - start;
        const response = { status: stream.statusCode, headers: new Headers(stream.headers) };
        const colo = response.headers.get("cf-ray")?.split("-").at(-1);
        stream.setEncoding("utf8");
        let html = "";
        stream.on("data", (chunk) => {
          html += chunk;
        });
        stream.on("error", reject);
        stream.on("end", () => resolve({ response, html, ttfb, colo }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function comparableBody({ response, html }, path) {
  const requestId = response.headers.get("x-request-id");
  if (path === "/about/__data.json" && response.status === 200) {
    const payload = JSON.parse(html);
    const { data } = payload.nodes[0];
    // SvelteKit's serialized root layout maps field names to value indexes.
    const index = data[0].requestId;
    assert.ok(Number.isInteger(index) && index > 0);
    assert.equal(data[index], requestId, `${path} layout request ID`);
    data[index] = null;
    return JSON.stringify(payload);
  }
  if (response.status < 400) return html;
  const supportReference = /(<code data-testid="error-support-reference">)([^<]+)(<\/code>)/g;
  return html.replace(supportReference, (_, open, reference, close) => {
    assert.equal(reference, requestId, `${path} support reference`);
    return open + close;
  });
}

function sameRepresentation(actual, expected, path) {
  assert.equal(actual.response.status, expected.response.status, path);
  assert.equal(comparableBody(actual, path), comparableBody(expected, path), path);
  for (const name of [
    "content-security-policy",
    "x-robots-tag",
    "content-type",
    "x-two-renderer",
    "location",
  ]) {
    assert.equal(actual.response.headers.get(name), expected.response.headers.get(name), name);
  }
}

function hitMatchesWorker(hit, baseline) {
  assert.equal(hit.response.status, 200);
  assert.equal(hit.response.headers.get(cacheStatus), "HIT");
  sameRepresentation(hit, baseline, "/about");
  assert.equal(hit.response.headers.get("set-cookie"), null);
}

let baseline = await read("/about", workerHeaders);
for (let retry = 0; [404, 500, 503].includes(baseline.response.status) && retry < 5; retry++) {
  await delay(500);
  baseline = await read("/about", workerHeaders);
}
assert.equal(baseline.response.status, 200);
assert.equal(baseline.response.headers.get(cacheStatus), null);
assert.equal(baseline.response.headers.get("x-two-renderer"), "kit");
assert.equal(baseline.response.headers.get("x-robots-tag"), "noindex, nofollow");
assert.match(baseline.response.headers.get("content-security-policy") ?? "", /script-src 'self'/);
const canonical = baseline.html.match(/<link[^>]+rel="canonical"[^>]+>/)?.[0];
assert.ok(canonical?.includes(`href="${origin}/about"`), "isolated canonical URL");
assert.match(baseline.colo ?? "", /^[A-Z]{3}$/);
const documentHash = createHash("sha256").update(baseline.html).digest("hex");

let cold = await read();
const warmLocations = new Set(purgeColos.split(","));
for (let retry = 0; retry < 10; retry++) {
  if (
    cold.response.headers.get(cacheStatus) === "MISS" &&
    (!purgeHash || warmLocations.has(cold.colo))
  ) {
    break;
  }
  await delay(350);
  cold = await read();
}
if (purgeHash) {
  assert.ok(
    warmLocations.has(cold.colo),
    "the purge must prove a miss in a previously warm location",
  );
}
assert.equal(
  cold.response.headers.get(cacheStatus),
  "MISS",
  `cold response status ${cold.response.status} in ${cold.colo}`,
);
assert.equal(cold.html, baseline.html);
let warm = await read();
for (let retry = 0; retry < 5; retry++) {
  if (warm.colo === cold.colo && warm.response.headers.get(cacheStatus) === "HIT") break;
  await delay(250);
  warm = await read();
}
assert.equal(warm.colo, cold.colo);
hitMatchesWorker(warm, baseline);
if (purgeHash) {
  assert.equal(documentHash, purgeHash);
  console.log(JSON.stringify({ purge: "MISS then HIT", documentHash, colo: warm.colo }));
} else {
  for (const [path, headers, method] of [
    ["/about", { cookie: "__Host-two_session=synthetic" }],
    ["/about", { "sec-gpc": "1" }],
    ["/about", { "sec-purpose": "prefetch" }],
    ["/about", { "if-none-match": '"fixture"' }],
    ["/about", { accept: "application/json" }],
    ["/about", {}, "HEAD"],
    ["/about?campaign=fixture"],
    ["/about/"],
    ["/about/__data.json"],
  ]) {
    const bypass = await read(path, headers, method);
    const control = await read(path, { ...headers, ...workerHeaders }, method);
    assert.equal(bypass.response.headers.get(cacheStatus), null, path);
    sameRepresentation(bypass, control, path);
  }

  for (const site of ["same-origin", "cross-site"]) {
    const navigation = {
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": site,
    };
    const candidate = await read("/about", navigation);
    const control = await read("/about", { ...navigation, ...workerHeaders });
    assert.equal(control.response.status, 200);
    assert.match(candidate.response.headers.get(cacheStatus) ?? "", /^(?:HIT|MISS)$/);
    sameRepresentation(candidate, control, site);
  }

  const pairsByLocation = new Map();
  let discardedPairs = 0;
  let samples;
  for (let attempt = 0; !samples && attempt < 63; attempt++) {
    const bypass = await read("/about", workerHeaders);
    const hit = await read();
    assert.equal(bypass.response.headers.get(cacheStatus), null);
    if (
      bypass.response.status !== 200 ||
      bypass.colo !== hit.colo ||
      hit.response.headers.get(cacheStatus) !== "HIT"
    ) {
      discardedPairs++;
      continue;
    }
    assert.equal(bypass.html, baseline.html);
    hitMatchesWorker(hit, baseline);
    const pairs = pairsByLocation.get(hit.colo) ?? [];
    pairs.push([bypass.ttfb, hit.ttfb]);
    pairsByLocation.set(hit.colo, pairs);
    if (pairs.length === 21) samples = { colo: hit.colo, pairs };
  }
  assert.ok(samples, "the comparison requires 21 pairs in the same Cloudflare location");
  const p50 = (index) =>
    Number(
      samples.pairs
        .map((pair) => pair[index])
        .toSorted((a, b) => a - b)[10]
        .toFixed(1),
    );
  console.log(
    JSON.stringify({
      documentHash,
      colo: samples.colo,
      warmColos: [...new Set([warm.colo, samples.colo])].join(","),
      samples: samples.pairs.length,
      discardedPairs,
      workerP50Ms: p50(0),
      edgeP50Ms: p50(1),
    }),
  );
}
