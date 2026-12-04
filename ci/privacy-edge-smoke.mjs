import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { readLiveProductionCommit } from "./production-deploy-gate.mjs";
import { APEX_ORIGIN } from "./operator-constants.mjs";

const mode = process.argv[2];
if (mode === "serving-sha") {
  const expected = process.env.DEPLOY_SHA;
  assert.match(expected ?? "", /^[a-f0-9]{40}$/);
  assert.equal(await readLiveProductionCommit(), expected);
} else {
  assert.ok(["attached", "detached"].includes(mode));
  const path = `${APEX_ORIGIN}/privacy`;
  const request = (url, headers) =>
    fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const markdown = await request(`${path}.md`, { "cache-control": "no-cache" });
  assert.equal(markdown.status, 200);
  const version = (await markdown.text()).match(/^Version ([1-9]\d*)\r?$/m)?.[1];
  assert.ok(version, "privacy Markdown must identify the published version");
  const header = "x-two-privacy-cache";
  let html;
  let page;
  for (let attempt = 0; attempt < 8; attempt++) {
    page = await request(path, { accept: "text/html" });
    html = await page.text();
    const state = page.headers.get(header);
    if (page.status === 200 && state === (mode === "attached" ? "hit" : null)) break;
    await delay(1000);
  }
  assert.equal(page.status, 200);
  assert.equal(page.headers.get(header), mode === "attached" ? "hit" : null);
  assert.match(html, new RegExp(`>Version ${version}, current policy\\s*<`));
  assert.ok(html.includes(`rel="canonical" href="${path}"`));
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("strict-transport-security") ?? "", /max-age=[1-9]/);
  assert.equal(page.headers.get("set-cookie"), null);
  if (mode === "attached") {
    assert.equal(page.headers.get("x-two-renderer"), "kit");
    assert.equal(page.headers.get("cache-control"), "private, no-store");
    for (const [url, headers] of [
      [path, { "sec-gpc": "1" }],
      [path, { cookie: "two_edge_smoke=1" }],
      [`${path}?source=edge-smoke`, {}],
    ]) {
      const bypass = await request(url, headers);
      assert.equal(bypass.status, 200);
      assert.equal(bypass.headers.get(header), null);
      await bypass.body?.cancel();
    }
  }
  console.log(`Privacy edge ${mode}; published policy version ${version}.`);
}
