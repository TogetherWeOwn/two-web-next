import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { publicAssetPaths } from "../ci/kit-asset-routing.mjs";
import { describe, expect, it, vi } from "vitest";
import app from "./helpers/site-app";
import { PINNED_ASSET_CACHE_CONTROL } from "../src/pinned-assets";

const baseEnv = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "test-client",
  DISCORD_CLIENT_SECRET: "test-secret",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_BOT_TOKEN: "test-bot",
  DISCORD_INVITE_URL: "https://discord.gg/test",
  SESSION_SECRET: "test-session-signing-key-at-least-32-bytes",
};
const bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x80, 0xff, 0x0a]);
const etag = '"synthetic-font-v1"';
const assetCache = "public, max-age=120";
const fontHeaders = {
  "content-type": "font/woff2",
  "content-length": String(bytes.byteLength),
  "cache-control": assetCache,
  etag,
};

const fixture = (response: Response) => {
  const fetch = vi.fn(async (_request: Request) => response);
  return { fetch, env: { ...baseEnv, ASSETS: { fetch } } };
};

const requestFor = (path: string, method = "GET", headers?: HeadersInit) =>
  new Request(`${baseEnv.APP_URL}${path}`, { method, headers });

describe("Kit static asset passthrough contracts", () => {
  it("keeps the public inventory in sync with the build", () => {
    execFileSync(process.execPath, ["ci/build-public-assets.mjs", "--check"]);
  });

  it.each(["GET", "HEAD"])("%s serves every public file", async (method) => {
    for (const path of publicAssetPaths()) {
      const file = readFileSync(`public${path}`);
      const headers = { etag, "cache-control": assetCache, "content-length": String(file.length) };
      const { fetch, env } = fixture(new Response(file, { headers }));
      const request = requestFor(path, method);
      const res = await app.fetch(request, env);
      expect(fetch, path).toHaveBeenCalledExactlyOnceWith(request);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("etag"), path).toBe(etag);
      expect(res.headers.get("content-length"), path).toBe(String(file.length));
      expect(res.headers.get("cache-control"), path).toBe(
        /^\/fonts\/[^/]+\.woff2$/.test(path) ? PINNED_ASSET_CACHE_CONTROL : assetCache,
      );
      expect(
        Buffer.from(await res.arrayBuffer()).equals(method === "GET" ? file : Buffer.alloc(0)),
        path,
      ).toBe(true);
    }
  });

  it("keeps Kit's generated public environment endpoint outside asset lookup", async () => {
    const { fetch, env } = fixture(new Response("unexpected"));
    const res = await app.fetch(requestFor("/_app/env.js"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("isolates late and failed asset reads from another visitor's misses and retries", async () => {
    let release!: (response: Response) => void;
    let start!: () => void;
    const late = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const fetch = vi
      .fn(async () => new Response("retry"))
      .mockImplementationOnce(() => {
        start();
        return late;
      })
      .mockRejectedValueOnce(new Error("fixture unavailable"));
    const env = { ...baseEnv, ASSETS: { fetch } };
    const first = app.fetch(requestFor("/styles.css"), env);
    await started;
    const visitor = fixture(new Response("stale asset"));
    const miss = requestFor("/old.css", "GET", { "if-none-match": etag, cookie: "old=1" });
    for (let i = 0; i < 2; i++) {
      const response = await app.fetch(miss.clone(), visitor.env);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("We cannot find that page");
    }
    expect(visitor.fetch).not.toHaveBeenCalled();
    const failure = await app.fetch(requestFor("/styles.css"), env);
    expect(failure.status).toBe(500);
    expect(failure.headers.get("cache-control")).toContain("no-store");
    expect(await (await app.fetch(requestFor("/styles.css"), env)).text()).toBe("retry");
    release(new Response("first"));
    expect(await (await first).text()).toBe("first");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["GET", "HEAD"])(
    "%s preserves registered font metadata and binary bytes (HEAD has no body)",
    async (method) => {
      const { fetch, env } = fixture(new Response(bytes, { headers: fontHeaders }));
      const request = requestFor("/fonts/ember-home-sans-v1.woff2", method);
      const res = await app.fetch(request, env);

      expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
      expect(fetch.mock.calls[0]![0].method).toBe(method);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("font/woff2");
      expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("cache-control")).toBe(PINNED_ASSET_CACHE_CONTROL);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(
        method === "HEAD" ? new Uint8Array() : bytes,
      );
    },
  );

  it.each(["GET", "HEAD"])("%s preserves a pinned font 304 and its ETag", async (method) => {
    const { fetch, env } = fixture(
      new Response(null, { status: 304, headers: { etag, "cache-control": assetCache } }),
    );
    const request = requestFor("/fonts/ember-home-sans-v1.woff2?revision=1", method, {
      "if-none-match": etag,
    });
    const res = await app.fetch(request, env);

    expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(fetch.mock.calls[0]![0].headers.get("if-none-match")).toBe(etag);
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("cache-control")).toBe(PINNED_ASSET_CACHE_CONTROL);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await res.text()).toBe("");
  });

  it.each(["/islands%2Favatar.js", "/islands//avatar.js", "/islands/%61vatar.js"])(
    "passes through the binding's canonical redirect for %s",
    async (path) => {
      const { fetch, env } = fixture(
        new Response(null, { status: 307, headers: { location: "/islands/avatar.js" } }),
      );
      const request = requestFor(path);
      const res = await app.fetch(request, env);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/islands/avatar.js");
    },
  );

  describe.each([
    "/unknown-address",
    "/missing.css",
    "/fonts/missing.woff2",
    "/styles.css/",
    "/fonts/fixture%20name.woff2",
    "/fonts%2Ffixture.woff2",
    "/fonts/nested/fixture.woff2",
    "/fonts/fixture.woff2/",
    "/fonts/ember-home-sans-v1.woff2/",
    "/islands/nested/fixture.js?revision=1",
    "/e/example/rsvp",
    "/events/example/publish",
    "/_app/immutable/chunks/old.js",
    "/_app/immutable/a%ZZ",
    "/%5Fapp/immutable/removed.js",
    "/_app/version.json/",
    "/_app/not-real",
    "/%73tyles.css/",
    "/%2573tyles.css",
    "/islands%2Fmissing.js",
    "/styles.css%ZZ",
    "/fonts//missing.woff2",
  ])("unshipped path %s", (path) => {
    it.each(["GET", "HEAD"])("%s returns the branded 404 without a lookup", async (method) => {
      const { fetch, env } = fixture(new Response(null, { status: 404 }));
      const res = await app.fetch(requestFor(path, method), env);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      expect(res.headers.has("set-cookie")).toBe(false);
      expect(res.headers.has("etag")).toBe(false);
      expect(res.headers.has("location")).toBe(false);
      if (method === "HEAD") expect(await res.text()).toBe("");
      else expect(await res.text()).toContain("We cannot find that page");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe.each(["/styles.css", "/fonts/ember-home-sans-v1.woff2", "/islands/avatar.js"])(
    "asset miss at %s",
    (path) => {
      it.each(["GET", "HEAD"])(
        "%s replaces the binding 404 with the branded no-store response",
        async (method) => {
          const { fetch, env } = fixture(
            new Response("synthetic asset miss", {
              status: 404,
              headers: { ...fontHeaders, "x-asset-only": "miss" },
            }),
          );
          const request = requestFor(path, method);
          const res = await app.fetch(request, env);

          expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
          expect(res.status).toBe(404);
          expect(res.headers.get("content-type")).toContain("text/html");
          expect(res.headers.get("cache-control")).toBe("no-store, private");
          expect(res.headers.get("etag")).toBeNull();
          expect(res.headers.get("x-asset-only")).toBeNull();
          expect(res.headers.get("location")).toBeNull();
          const body = await res.text();
          if (method === "HEAD") expect(body).toBe("");
          else expect(body).toContain("We cannot find that page");
          expect(body).not.toContain("synthetic asset miss");
        },
      );
    },
  );

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "%s on a known static path never calls ASSETS",
    async (method) => {
      const { fetch, env } = fixture(new Response(bytes, { headers: fontHeaders }));
      const request = requestFor("/fonts/ember-home-sans-v1.woff2", method, {
        origin: baseEnv.APP_URL,
      });
      const res = await app.fetch(request, env);

      expect(res.status).toBe(404);
      expect(fetch).not.toHaveBeenCalled();
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("We cannot find that page");
    },
  );

  it.each([
    ["/fonts/ember-home-sans-v1.woff2?revision=1", true],
    ["/fonts/%65mber-home-sans-v1.woff2", true],
    ["/%66onts/ember-home-sans-v1.woff2", false],
    ["/%73tyles.css", false],
    ["/islands/avatar.js?revision=1", false],
  ] as const)("delegates %s without a redirect or path rewrite", async (path, pinned) => {
    const { fetch, env } = fixture(new Response(bytes, { headers: fontHeaders }));
    const request = requestFor(path);
    const res = await app.fetch(request, env);

    expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(fetch.mock.calls[0]![0].url).toBe(`${baseEnv.APP_URL}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe(pinned ? PINNED_ASSET_CACHE_CONTROL : assetCache);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });
});
