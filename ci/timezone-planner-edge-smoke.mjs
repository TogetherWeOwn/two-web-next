import assert from "node:assert/strict";
import { get } from "node:https";
import { setTimeout } from "node:timers/promises";

const origin = "https://togetherweown.com";
const path = "/tools/timezone-planner";
const mode = process.argv[2];
if (mode === "serving-sha") {
  const sha = process.env.DEPLOY_SHA;
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  const response = await fetch(`${origin}/up`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revision?.commit, sha);
} else {
  assert.ok(["attached", "detached"].includes(mode));
  for (let attempt = 0; attempt < 6; attempt++) {
    const start = performance.now();
    const response = await new Promise((resolve, reject) => {
      get(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) }, resolve).on("error", reject);
    });
    const cache = response.headers["x-two-planner-cache"];
    console.log(
      `Planner ${cache} ${response.headers["cf-ray"]} ${Math.round(performance.now() - start)} ms`,
    );
    const html = Buffer.concat(await Array.fromAsync(response)).toString();
    if (response.statusCode === 200 && cache === (mode === "attached" ? "hit" : undefined)) {
      assert.match(response.headers["content-security-policy"] ?? "", /script-src 'self'/);
      assert.ok(html.includes(`rel="canonical" href="${origin}${path}"`));
      assert.ok(html.includes(`<form action="${path}" method="get"`));
      process.exit(0);
    }
    await setTimeout(1000);
  }
  throw new Error(`Planner route still not ${mode}`);
}
