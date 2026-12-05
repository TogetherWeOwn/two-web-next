import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";

const token = "0".repeat(32);
const hostname = "status.example.test";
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
    {
      name: "default-off",
      bindings: {
        STATUS_RUM_HOSTNAME: `default-off.${hostname}`,
        STATUS_RUM_SITE_TOKEN: token,
      },
    },
    {
      name: "flag-off",
      bindings: {
        STATUS_RUM_ENABLED: "false",
        STATUS_RUM_HOSTNAME: `flag-off.${hostname}`,
        STATUS_RUM_SITE_TOKEN: token,
      },
    },
    {
      name: "no-token",
      bindings: { STATUS_RUM_ENABLED: "true", STATUS_RUM_HOSTNAME: `no-token.${hostname}` },
    },
    {
      name: "invalid-token",
      bindings: {
        STATUS_RUM_ENABLED: "true",
        STATUS_RUM_HOSTNAME: `invalid-token.${hostname}`,
        STATUS_RUM_SITE_TOKEN: "<invalid>",
      },
    },
    {
      name: "no-hostname",
      bindings: { STATUS_RUM_ENABLED: "true", STATUS_RUM_SITE_TOKEN: token },
    },
    {
      name: "enabled",
      bindings: {
        STATUS_RUM_ENABLED: "true",
        STATUS_RUM_HOSTNAME: hostname,
        STATUS_RUM_SITE_TOKEN: token,
      },
    },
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

it.each(["default-off", "flag-off", "no-token", "invalid-token", "no-hostname"])(
  "serves cacheable HTML without a beacon for %s",
  async (name) => {
    const fixture = await worker.getWorker(name);
    const response = await fixture.fetch(`https://${name}.${hostname}/`);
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
    const url = `https://${hostname}:${gpcFirst ? 8443 : 8444}/`;
    for (const [index, gpc] of [gpcFirst, !gpcFirst].entries()) {
      const response = await fixture.fetch(url, {
        headers: gpc ? { "Sec-GPC": "1" } : {},
      });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Fixture-Renderer")).toBe(index === 0 ? "MISS" : "HIT");
      expect(response.headers.get("X-Fixture-Shared-Stored")).toBe("false");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store, no-transform");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Security-Policy")).toBe(
        "default-src 'self'; script-src https://static.cloudflareinsights.com/beacon.min.js; connect-src https://cloudflareinsights.com",
      );
      expect(response.headers.has("ETag")).toBe(false);
      expect(response.headers.has("Last-Modified")).toBe(false);
      expect(response.headers.has("Set-Cookie")).toBe(false);
      expect(body).toContain("<main>All systems operational</main>");
      expect(body.match(beacon) ?? []).toHaveLength(gpc ? 0 : 1);
      if (gpc) {
        expect(body).not.toMatch(rumMarker);
      } else {
        expect(body).toContain(
          `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" referrerpolicy="no-referrer" data-cf-beacon='{"token":"${token}","spa":false}'></script></body>`,
        );
        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      }
    }
  },
);

it("honors GPC when intermediaries coalesce header values", async () => {
  const fixture = await worker.getWorker("enabled");
  const response = await fixture.fetch(`https://${hostname}:8445/`, {
    headers: { "Sec-GPC": "0, 1" },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).not.toMatch(rumMarker);
});

it("keeps an alternate hostname beacon-free when enabled", async () => {
  const fixture = await worker.getWorker("enabled");
  const response = await fixture.fetch(`https://preview.${hostname}/`);
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Fixture-Shared-Stored")).toBe("true");
  expect(await response.text()).not.toMatch(rumMarker);
});

it.each([
  ["GET", "/private/synthetic-marker", 200, "html", 443],
  ["GET", "/?key=synthetic-marker", 200, "html", 443],
  ["GET", "/", 200, "json", 8446],
  ["GET", "/", 302, "redirect", 8447],
  ["GET", "/", 500, "error", 8448],
  ["HEAD", "/", 200, "html", 443],
  ["POST", "/", 200, "html", 443],
])(
  "passes through %s %s with status %i (%s)",
  async (method, path, status, responseFixture, port) => {
    const fixture = await worker.getWorker("enabled");
    // Alternate ports give each GET representation its own cache key on the eligible hostname.
    const response = await fixture.fetch(`https://${hostname}:${port}${path}`, {
      method,
      redirect: "manual",
      headers: { "X-Fixture-Response": responseFixture },
    });
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control") ?? "").not.toContain("no-store");
    expect(await response.text()).not.toMatch(rumMarker);
  },
);
