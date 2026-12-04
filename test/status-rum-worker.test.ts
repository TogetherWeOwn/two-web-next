import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";

const token = "0".repeat(32);
const origin = "https://status.example.test";
const beacon = /<script\b[^>]*data-cf-beacon=[^>]*><\/script>/g;
const rumMarker = /static\.cloudflareinsights\.com\/beacon|data-cf-beacon|\/cdn-cgi\/rum/;
let worker: Miniflare;

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ["test/fixtures/status-rum-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
  });
  const script = outputFiles[0]?.text;
  if (!script) throw new Error("Status fixture bundle is empty");
  const configs: { name: string; bindings: Record<string, string> }[] = [
    { name: "default-off", bindings: { STATUS_RUM_SITE_TOKEN: token } },
    {
      name: "flag-off",
      bindings: { STATUS_RUM_ENABLED: "false", STATUS_RUM_SITE_TOKEN: token },
    },
    { name: "no-token", bindings: { STATUS_RUM_ENABLED: "true" } },
    {
      name: "invalid-token",
      bindings: { STATUS_RUM_ENABLED: "true", STATUS_RUM_SITE_TOKEN: "<invalid>" },
    },
    { name: "enabled", bindings: { STATUS_RUM_ENABLED: "true", STATUS_RUM_SITE_TOKEN: token } },
  ];
  worker = new Miniflare(
    convertV4MiniflareOptions({
      workers: configs.map(({ name, bindings }) => ({
        name,
        bindings,
        modules: true,
        script,
        compatibilityDate: "2026-09-29",
        outboundService: async () => {
          throw new Error("Status fixture forbids outbound network");
        },
      })),
    }),
  );
});

afterAll(async () => {
  await worker?.dispose();
});

it.each(["default-off", "flag-off", "no-token", "invalid-token"])(
  "serves cacheable HTML without a beacon for %s",
  async (name) => {
    const fixture = await worker.getWorker(name);
    const response = await fixture.fetch(`${origin}/?case=${name}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Fixture-Shared-Stored")).toBe("true");
    expect(response.headers.get("ETag")).toBe('"status-html"');
    expect(await response.text()).not.toMatch(rumMarker);
  },
);

it.each([false, true])(
  "keeps both variants out of the shared cache (GPC first: %s)",
  async (gpcFirst) => {
    const fixture = await worker.getWorker("enabled");
    for (const [index, gpc] of [gpcFirst, !gpcFirst].entries()) {
      const response = await fixture.fetch(`${origin}/?gpc-first=${gpcFirst}`, {
        headers: gpc ? { "Sec-GPC": "1" } : {},
      });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Fixture-Renderer")).toBe(index === 0 ? "MISS" : "HIT");
      expect(response.headers.get("X-Fixture-Shared-Stored")).toBe("false");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store, no-transform");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'self'");
      expect(response.headers.has("ETag")).toBe(false);
      expect(response.headers.has("Last-Modified")).toBe(false);
      expect(response.headers.has("Set-Cookie")).toBe(false);
      expect(body).toContain("<main>All systems operational</main>");
      expect(body.match(beacon) ?? []).toHaveLength(gpc ? 0 : 1);
      if (gpc) {
        expect(body).not.toMatch(rumMarker);
      } else {
        expect(body).toContain(
          `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" referrerpolicy="no-referrer" data-cf-beacon='{"token":"${token}"}'></script></body>`,
        );
        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      }
    }
  },
);

it("honors GPC when intermediaries coalesce header values", async () => {
  const fixture = await worker.getWorker("enabled");
  const response = await fixture.fetch(`${origin}/?case=combined-gpc`, {
    headers: { "Sec-GPC": "0, 1" },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).not.toMatch(rumMarker);
});

it.each([
  ["GET", "/health.json", 200],
  ["GET", "/redirect", 302],
  ["GET", "/error", 500],
  ["HEAD", "/", 200],
  ["POST", "/", 200],
])("passes through %s %s without a beacon", async (method, path, status) => {
  const fixture = await worker.getWorker("enabled");
  const response = await fixture.fetch(`${origin}${path}`, { method, redirect: "manual" });
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control") ?? "").not.toContain("no-store");
  expect(await response.text()).not.toMatch(rumMarker);
});
