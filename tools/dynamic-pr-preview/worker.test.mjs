import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const workerModule = "data:text/javascript,export class WorkerEntrypoint {}";
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: workerModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { default: worker } = await import("./worker.mjs");
hooks.deregister();

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const ORIGIN = "https://preview.example";

test("only full SHA URLs and read methods reach the Loader", async () => {
  for (const [path, method, status] of [
    ["/abc/", "GET", 404],
    [`/${SHA.toUpperCase()}/`, "GET", 404],
    [`/${SHA}/`, "POST", 405],
    [`/${SHA}`, "GET", 308],
  ]) {
    const response = await worker.fetch(new Request(ORIGIN + path, { method }), {}, {});
    assert.equal(response.status, status);
    if (status === 308) assert.equal(response.headers.get("Location"), `/${SHA}/`);
  }
});

test("namespaces redirects and denies same-origin privileges to loaded code", async () => {
  const assetBinding = {};
  const bucket = {
    async get(key) {
      assert.equal(key, `${SHA}/bundle.json`);
      return {
        size: 100,
        json: async () => ({
          "_worker.js": { js: "export default {}" },
          "test.wasm": { wasm: "AGFzbQEAAAA=" },
        }),
      };
    },
  };
  const context = {
    exports: {
      PreviewAssets({ props }) {
        assert.deepEqual(props, { sha: SHA });
        return assetBinding;
      },
    },
  };
  const env = {
    BUNDLES: bucket,
    LOADER: {
      get(id, load) {
        assert.equal(id, `two-web-next:${SHA}`);
        return {
          getEntrypoint: () => ({
            async fetch(request) {
              const code = await load();
              assert.equal(code.globalOutbound, null);
              assert.deepEqual(Object.keys(code.env).sort(), [
                "APP_URL",
                "ASSETS",
                "DEALS_HUB_ENABLED",
                "GAME_REVIEWS_ENABLED",
                "IGDB_GAMES_ENABLED",
                "KIT_ROUTE_EVENTS",
                "KIT_ROUTE_HOME",
                "KIT_ROUTE_SEO",
                "KIT_ROUTE_STATIC",
              ]);
              assert.equal(code.env.ASSETS, assetBinding);
              assert.ok(code.modules["test.wasm"].wasm instanceof ArrayBuffer);
              assert.equal(request.url, `${ORIGIN}/about?q=1`);
              assert.equal(request.redirect, "manual");
              assert.equal(request.headers.get("Cookie"), null);
              assert.equal(request.headers.get("Authorization"), null);
              return new Response(null, {
                status: 302,
                headers: { Location: "/faq#one", "Set-Cookie": "example=example" },
              });
            },
          }),
        };
      },
    },
  };
  const response = await worker.fetch(
    new Request(`${ORIGIN}/${SHA}/about?q=1`, {
      headers: { Cookie: "example=example", Authorization: "Bearer example" },
    }),
    env,
    context,
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), `/${SHA}/faq#one`);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.match(response.headers.get("Content-Security-Policy"), /^sandbox;/);
  assert.equal(response.headers.get("Server-Timing"), 'bundle;desc="loaded"');
});

test("refuses redirects away from the preview origin", async () => {
  const env = {
    LOADER: {
      get: () => ({
        getEntrypoint: () => ({
          fetch: async () => Response.redirect("https://elsewhere.example/"),
        }),
      }),
    },
  };
  const result = await worker.fetch(new Request(`${ORIGIN}/${SHA}/about`), env, {});
  assert.equal(result.status, 502);
  assert.equal(result.headers.get("Location"), null);
});
