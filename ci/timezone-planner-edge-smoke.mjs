import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";

const origin = "https://togetherweown.com";
const path = "/tools/timezone-planner";

async function planner(query = "", extraHeaders = {}) {
  const start = performance.now();
  const response = await fetch(`${origin}${path}${query}`, {
    headers: { accept: "text/html", ...extraHeaders },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const ttfb = Math.round(performance.now() - start);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  const html = await response.text();
  assert.ok(html.includes(`rel="canonical" href="${origin}${path}"`));
  assert.ok(html.includes(`<form action="${path}" method="get"`));
  return {
    cache: response.headers.get("x-two-planner-cache"),
    html,
    ttfb,
    headers: response.headers,
  };
}

const mode = process.argv[2];
if (mode === "serving-sha") {
  const sha = process.env.DEPLOY_SHA;
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  const response = await fetch(`${origin}/up`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revision?.commit, sha, "unexpected serving app revision");
} else if (mode === "attached") {
  const first = await planner();
  let warm = first;
  for (let attempt = 0; attempt < 5; attempt++) {
    await setTimeout(1000);
    warm = await planner();
    if (warm.cache === "hit") break;
  }
  assert.equal(warm.cache, "hit");
  assert.equal(warm.html, first.html);
  assert.match(warm.headers.get("cache-control") ?? "", /^private, (no-store|max-age=300)$/);
  assert.equal(warm.headers.get("age"), null);
  assert.equal(warm.headers.get("set-cookie"), null);
  for (const [query, headers] of [
    ["?date=2027-07-10"],
    ["?date=2027-07-10&region=uk"],
    ["", { cookie: "planner-smoke=1" }],
    ["", { "sec-gpc": "1" }],
  ]) {
    const bypass = await planner(query, headers);
    assert.equal(bypass.cache, "bypass");
    assert.equal(bypass.headers.get("cache-control"), "private, no-store");
    if (query) assert.ok(bypass.html.includes('value="2027-07-10"'));
  }
  console.log(`Planner edge served a shared hit, ${first.ttfb} ms first and ${warm.ttfb} ms warm`);
} else if (mode === "detached") {
  assert.ok(
    [null, "bypass"].includes((await planner()).cache),
    "planner edge route still attached",
  );
} else {
  throw new Error("Use serving-sha, attached or detached");
}
