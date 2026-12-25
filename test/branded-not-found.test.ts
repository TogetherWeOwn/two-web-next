import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { renderNotFoundDocument } from "../src/error-responses";
import { brandedNotFoundFallback } from "../src/http/not-found";
import app from "../src/index";
import { cachedNotFoundSuggestions } from "../src/not-found-suggestions";
import { dispatchHookRequest, type HookDispatchDeps } from "../src/route-ownership";

vi.mock("../src/not-found-suggestions", { spy: true });

const env = { APP_URL: "https://wildcard.example.test" } as Env;
const suggestions = [
  {
    key: "fixture-event",
    title: "Café & board games",
    startsAt: new Date("2026-07-02T18:00:00Z"),
    location: "Lobby <East>",
  },
];

const request = new Request(`${env.APP_URL}/parity-unregistered`, {
  headers: { "cf-ray": "0123456789abcdef" },
});
const headRequest = new Request(request, { method: "HEAD" });

it("preserves the mounted wildcard document and headers for GET and HEAD", async () => {
  vi.mocked(cachedNotFoundSuggestions).mockResolvedValue(suggestions);
  const get = await app.request(request, undefined, env);
  const head = await app.request(headRequest, undefined, env);
  const bytes = Buffer.from(await get.arrayBuffer());

  const html = bytes.toString();
  expect(get.status).toBe(404);
  expect(html).toContain("We cannot find that page");
  expect(html).toContain("Café &amp; board games");
  expect(html).not.toContain("Lobby <East>");
  expect(Object.fromEntries(get.headers)).toMatchInlineSnapshot(`
    {
      "cache-control": "no-store, private",
      "content-security-policy": "default-src 'self'; base-uri 'self'; connect-src 'self'; object-src 'none'; img-src 'self' https://cdn.discordapp.com; frame-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; frame-ancestors 'none'; form-action 'self'; report-to csp-endpoint",
      "content-type": "text/html; charset=UTF-8",
      "cross-origin-embedder-policy": "credentialless",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "origin-agent-cluster": "?1",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "referrer-policy": "strict-origin-when-cross-origin",
      "reporting-endpoints": "csp-endpoint="/csp-reports"",
      "x-content-type-options": "nosniff",
      "x-dns-prefetch-control": "off",
      "x-download-options": "noopen",
      "x-frame-options": "DENY",
      "x-permitted-cross-domain-policies": "none",
      "x-request-id": "0123456789abcdef",
      "x-robots-tag": "noindex, nofollow",
      "x-xss-protection": "0",
    }
  `);
  expect(head.status).toBe(get.status);
  expect([...head.headers]).toEqual([...get.headers]);
  expect(head.body).toBeNull();

  const render = vi.fn(() => renderNotFoundDocument(suggestions));
  const fallback = await brandedNotFoundFallback(request, render);
  const headFallback = await brandedNotFoundFallback(headRequest, render);
  expect(fallback.status).toBe(get.status);
  expect([...fallback.headers]).toEqual([
    ["cache-control", get.headers.get("cache-control")],
    ["content-type", get.headers.get("content-type")],
  ]);
  expect(Buffer.from(await fallback.arrayBuffer())).toEqual(bytes);
  expect(headFallback.status).toBe(fallback.status);
  expect([...headFallback.headers]).toEqual([...fallback.headers]);
  expect(headFallback.body).toBeNull();
  expect(render).toHaveBeenCalledTimes(1);
});

it("serves only the two literal retired directory reads without entering page or member handlers", async () => {
  const render = vi.fn((_path: string) => renderNotFoundDocument(suggestions));
  const hono = vi.fn(async () => new Response("Hono"));
  const deps = {
    appUrl: env.APP_URL,
    notFoundPage: render,
    resolveUnmatched: hono,
    resolve: vi.fn(),
    sessionFor: vi.fn(),
    accessSink: vi.fn(),
  } satisfies HookDispatchDeps;
  const dispatch = (request: Request, url = new URL(request.url), isDataRequest = false) =>
    dispatchHookRequest({ request, url, route: { id: "/[...path]" }, isDataRequest }, deps);
  vi.mocked(cachedNotFoundSuggestions).mockResolvedValue(suggestions);

  for (const path of ["/members", "/members/"]) {
    for (const method of ["GET", "HEAD"]) {
      const probe = new Request(`${env.APP_URL}${path}?q=private-canary`, {
        method,
        headers: {
          accept: "application/json",
          "cf-ray": "0123456789abcdef",
          cookie: "__Host-two_session=private-canary",
        },
      });
      const direct = await app.request(probe, undefined, env);
      const native = await dispatch(probe);
      expect(native.status).toBe(404);
      expect(native.headers.get("x-two-renderer")).toBe("kit");
      native.headers.delete("x-two-renderer");
      expect([...native.headers]).toEqual([...direct.headers]);
      expect(await native.text()).toBe(await direct.text());
    }
  }
  expect(render.mock.calls).toEqual([["/members"], ["/members/"]]);
  expect(hono).not.toHaveBeenCalled();

  const bare = new Request(`${env.APP_URL}/members`);
  for (const [path, method] of [
    ["/%6dembers", "GET"],
    ["/members//", "GET"],
    ["/members/900000000000000001", "GET"],
    ["/members/__data.json", "GET"],
    ["/members", "POST"],
    ["/members/", "OPTIONS"],
  ]) {
    const probe = new Request(`${env.APP_URL}${path}`, { method });
    await dispatch(probe, new URL(bare.url));
    expect(hono).toHaveBeenLastCalledWith(probe);
  }
  await dispatch(bare, undefined, true);
  expect(hono).toHaveBeenLastCalledWith(bare);
  const foreign = new Request("https://foreign.example.test/members");
  await dispatch(foreign, new URL(bare.url));
  expect(hono).toHaveBeenLastCalledWith(foreign);
  expect(render).toHaveBeenCalledTimes(2);
  expect(deps.resolve).not.toHaveBeenCalled();
  expect(deps.sessionFor).not.toHaveBeenCalled();
  expect(deps.accessSink).not.toHaveBeenCalled();
});

it("gives a browser the branded page for an unknown deals or games address", async () => {
  const render = vi.fn((_path: string) => renderNotFoundDocument());
  const deps = {
    appUrl: env.APP_URL,
    catalog: { games: "true", deals: "true", index: "true" },
    notFoundPage: render,
    resolveUnmatched: vi.fn(),
    resolve: vi.fn(),
  } satisfies HookDispatchDeps;
  const dispatch = (
    path: string,
    accept?: string,
    init: RequestInit = {},
    isDataRequest = false,
  ) => {
    const request = new Request(`${env.APP_URL}${path}`, {
      ...init,
      ...(accept && { headers: { accept } }),
    });
    const event = { request, url: new URL(request.url), route: { id: null }, isDataRequest };
    return dispatchHookRequest(event, deps);
  };

  for (const path of ["/deals/nope", "/deals/a/b", "/games/Not_A_Slug"]) {
    const get = await dispatch(path, "text/html,*/*;q=0.8");
    expect(get.status).toBe(404);
    expect(get.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(get.headers.get("cache-control")).toContain("no-store");
    expect(await get.text()).toContain("We cannot find that page");
    const head = await dispatch(path, "text/html", { method: "HEAD" });
    expect(head.status).toBe(404);
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
    expect(head.body).toBeNull();
  }
  expect(render.mock.calls).toEqual([["/deals/nope"], ["/deals/a/b"], ["/games/Not_A_Slug"]]);

  for (const response of [
    await dispatch("/deals/nope"),
    await dispatch("/deals/nope", "application/json"),
    await dispatch("/deals/nope", "text/html", { method: "POST" }),
    await dispatch("/deals/nope", "text/html", {}, true),
  ]) {
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
  }
  expect(render).toHaveBeenCalledTimes(3);
  expect(deps.resolve).not.toHaveBeenCalled();
});
