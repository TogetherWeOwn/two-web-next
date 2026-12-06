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
  const { request: send } = await import("undici");
  const path = `${APEX_ORIGIN}/privacy`;
  // Node's fetch sets Sec-Fetch-Mode to cors. Send the document navigation headers directly.
  const request = (url, headers) =>
    send(url, {
      headers: {
        accept: "text/html",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        ...headers,
      },
      signal: AbortSignal.timeout(10_000),
    });
  const markdown = await request(`${path}.md`, { "cache-control": "no-cache" });
  assert.equal(markdown.statusCode, 200);
  const version = (await markdown.body.text()).match(/^Version ([1-9]\d*)\r?$/m)?.[1];
  assert.ok(version, "privacy Markdown must identify the published version");
  const header = "x-two-privacy-cache";
  const expectedState = mode === "attached" ? "hit" : undefined;
  let html;
  let page;
  for (let attempt = 0; attempt < 8; attempt++) {
    page = await request(path);
    html = await page.body.text();
    if (page.statusCode === 200 && page.headers[header] === expectedState) break;
    await delay(1000);
  }
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers[header], expectedState);
  assert.match(html, new RegExp(`>Version ${version}, current policy\\s*<`));
  assert.ok(html.includes(`rel="canonical" href="${path}"`));
  assert.match(page.headers["content-security-policy"] ?? "", /script-src 'self'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.match(page.headers["strict-transport-security"] ?? "", /max-age=[1-9]/);
  assert.equal(page.headers["set-cookie"], undefined);
  if (mode === "attached") {
    assert.equal(page.headers["x-two-renderer"], "kit");
    assert.equal(page.headers["cache-control"], "private, no-store");
    for (const [url, headers] of [
      [path, { "sec-gpc": "1" }],
      [path, { cookie: "two_edge_smoke=1" }],
      [`${path}?source=edge-smoke`, {}],
    ]) {
      const bypass = await request(url, headers);
      assert.equal(bypass.statusCode, 200);
      assert.equal(bypass.headers[header], undefined);
      await bypass.body.dump();
    }
  }
  console.log(`Privacy edge ${mode}; published policy version ${version}.`);
}
