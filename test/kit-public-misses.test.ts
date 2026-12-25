import { afterEach, expect, it, vi } from "vitest";
import hono from "../src/index";
import { PINNED_ASSET_CACHE_CONTROL } from "../src/pinned-assets";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

const origin = env.APP_URL;
const foreign = "https://foreign.example";

it.each([
  "/alerts/stop",
  "/census-missing",
  "/%E0%A4%A",
  "/rules/__data.json",
  "/robots.txt/",
  "/api/census-missing",
  "/api%2Fpublic/events",
  "/administer",
  "/memberships",
  "/ll%256ds.txt",
])("keeps the public HTML miss on Kit for %s", async (path) => {
  const fallback = vi.spyOn(hono, "fetch");
  for (const method of ["GET", "HEAD"]) {
    const response = await site.request(path, { method }, env);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    const body = await response.text();
    if (method === "HEAD") expect(body).toBe("");
    else expect(body).toContain('data-testid="error-home"');
  }
  expect(fallback).not.toHaveBeenCalled();
});

it("checks host and origin before assets or public misses", async () => {
  const fallback = vi.spyOn(hono, "fetch");
  const fetch = vi.fn(async () => new Response("asset"));
  const bindings = { ...env, ASSETS: { fetch } };
  for (const path of ["/hotzones/bogus?season=bad", "/hotzones/%FF", "/alerts/stop", "/missing"]) {
    for (const [headers, status, type] of [
      [{ host: "invalid.example", origin: foreign }, 404, "text/html"],
      [{ origin: foreign, accept: "application/json" }, 403, "application/json"],
      [{ origin: foreign, accept: "text/html" }, 403, "text/html"],
      [{ origin }, 404, "text/html"],
    ] as const) {
      const result = await site.request(path, { method: "POST", headers }, bindings);
      expect(result.status).toBe(status);
      expect(result.headers.get("content-type")).toContain(type);
      expect(result.headers.get("x-two-renderer")).toBe("kit");
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(result.headers.has("set-cookie")).toBe(false);
      if (status === 403) expect(result.headers.get("vary")).toContain("Accept");
    }
  }
  const rejected = await site.request(
    "/fonts/test.woff2",
    { headers: { host: "invalid.example" } },
    bindings,
  );
  expect(rejected.status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
});

it("preserves asset bodies and pinned font caching only on successful lookups", async () => {
  const fallback = vi.spyOn(hono, "fetch");
  const fetch = vi.fn(
    async (request: Request) =>
      new Response(request.method === "HEAD" ? null : "asset", {
        status: request.url.includes("missing") ? 404 : 200,
        headers: { "content-type": "font/woff2" },
      }),
  );
  for (const method of ["GET", "HEAD"]) {
    const reply = await site.request(
      "/fonts/test.woff2",
      { method },
      { ...env, ASSETS: { fetch } },
    );
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe(PINNED_ASSET_CACHE_CONTROL);
    expect(await reply.text()).toBe(method === "GET" ? "asset" : "");
  }
  const miss = await site.request("/fonts/missing.woff2", {}, { ...env, ASSETS: { fetch } });
  expect(miss.status).toBe(404);
  expect(miss.headers.get("cache-control")).toContain("no-store");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fallback).not.toHaveBeenCalled();
});

it.each(["/api/public", "/api/public/unknown", "/%61pi/public/unknown", "/api/public/events/"])(
  "returns the public API error before any asset lookup for %s",
  async (path) => {
    const fallback = vi.spyOn(hono, "fetch");
    const fetch = vi.fn(async () => new Response("unexpected asset"));
    for (const method of ["GET", "HEAD", "OPTIONS", "POST"]) {
      const result = await site.request(
        path,
        { method, headers: { origin } },
        { ...env, ASSETS: { fetch } },
      );
      expect(result.status).toBe(404);
      expect(result.headers.get("content-type")).toContain("application/json");
      expect(result.headers.get("cache-control")).toContain("no-store");
      if (method === "HEAD") expect(await result.text()).toBe("");
      else
        expect(await result.json()).toEqual({
          error: {
            code: "not_found",
            message: "No such API path.",
            request_id: result.headers.get("x-request-id"),
            next: "Check the API path and retry.",
          },
        });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  },
);
