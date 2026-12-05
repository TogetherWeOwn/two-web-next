import assert from "node:assert/strict";
import { get } from "node:https";
import { setTimeout } from "node:timers/promises";

const origin = "https://togetherweown.com";
const path = "/tools/timezone-planner";
const mode = process.argv[2];
if (mode === "serving-sha") {
  assert.match(process.env.DEPLOY_SHA ?? "", /^[a-f0-9]{40}$/);
  const response = await fetch(`${origin}/up`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revision?.commit, process.env.DEPLOY_SHA);
} else {
  const dom = await import("./rendered-page.mjs");
  assert.ok(["attached", "detached"].includes(mode));
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; ) {
    const start = performance.now();
    const response = await new Promise((resolve, reject) => {
      get(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) }, resolve).on("error", reject);
    });
    const cache = response.headers["x-two-planner-cache"];
    console.log(cache, response.headers["cf-ray"], { ttfbMs: performance.now() - start });
    const page = dom.parseRenderedPage(Buffer.concat(await Array.fromAsync(response)).toString());
    if (response.statusCode === 200 && cache === (mode === "attached" ? "hit" : undefined)) {
      assert.match(response.headers["content-security-policy"] ?? "", /script-src 'self'/);
      const hasElement = (tag, attrs) =>
        [...dom.renderedElements(page, { tag })].some((element) =>
          Object.keys(attrs).every((name) => dom.renderedAttribute(element, name) === attrs[name]),
        );
      assert.ok(hasElement("link", { rel: "canonical", href: origin + path }));
      assert.ok(hasElement("form", { action: path, method: "get" }));
      process.exit(0);
    }
    await setTimeout(2000);
  }
  throw new Error(`Planner route still not ${mode}`);
}
