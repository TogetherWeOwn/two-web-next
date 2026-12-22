import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { workerNodeBuiltins } from "../ci/worker-node-builtins.mjs";

const origin = "https://two.example.test";
const kitPage = `<!doctype html><html><head>
<link href="../_app/immutable/entry/start.js" rel="modulepreload">
<link href="../_app/immutable/nodes/1.js" rel="modulepreload">
<link rel="preload" href="/fonts/site.woff2" as="font" crossorigin="anonymous"/>
<link href="../_app/immutable/assets/0.css" rel="stylesheet"><title>Page</title></head>
<body><main><a href="/">Back to the homepage</a></main>
<script>{ import("../_app/immutable/entry/start.js"); }</script></body></html>`;
const clientCode = /modulepreload|<script|entry\/start\.js/;

let worker: Miniflare;
beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
        import { dispatchHookRequest } from "./src/route-ownership";
        export default {
          fetch(incoming) {
            const page = incoming.headers;
            const request = new Request(incoming.url, { method: incoming.method });
            return dispatchHookRequest(
              { request, url: new URL(request.url), route: { id: page.get("x-route") }, locals: {} },
              {
                appUrl: "${origin}",
                catalog: { games: "true", deals: "true", index: "true" },
                honoFetch: () => new Response("wrong renderer", { status: 599 }),
                resolve: async () =>
                  new Response(request.method === "HEAD" ? null : ${JSON.stringify(kitPage)}, {
                    status: Number(page.get("x-status")),
                    headers: { "content-type": "text/html" },
                  }),
              },
            );
          },
        };`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    plugins: [workerNodeBuiltins],
  });
  worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-09-29",
      compatibilityFlags: ["nodejs_compat"],
      outboundService: () => {
        throw new Error("External network forbidden");
      },
    }),
  );
  await worker.ready;
});
afterAll(() => worker?.dispose());

const serve = (path: string, route: string, status: number, method = "GET") =>
  worker.dispatchFetch(`${origin}${path}`, {
    method,
    headers: { "x-route": route, "x-status": String(status) },
  });

it("serves a missing game without client code and keeps the rest of the page", async () => {
  const response = await serve("/games/no-such-game", "/games/[slug]", 404);
  const html = await response.text();
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(html).not.toMatch(clientCode);
  for (const kept of [
    '<link rel="preload" href="/fonts/site.woff2" as="font" crossorigin="anonymous"/>',
    '<link href="../_app/immutable/assets/0.css" rel="stylesheet"><title>Page</title>',
    '<main><a href="/">Back to the homepage</a></main>',
  ])
    expect(html).toContain(kept);

  const head = await serve("/games/no-such-game", "/games/[slug]", 404, "HEAD");
  expect(head.status).toBe(404);
  expect(await head.text()).toBe("");
});

it.each([
  ["/games/known-game", "/games/[slug]", 200],
  ["/games/known-game", "/games/[slug]", 500],
  ["/games/known-game", "/games/[slug]", 503],
  ["/games", "/games", 404],
  ["/deals", "/deals", 404],
])("leaves %s on %s with status %i exactly as rendered", async (path, route, status) => {
  const response = await serve(path, route, status);
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(kitPage);
});
