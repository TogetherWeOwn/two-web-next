// Protector credit: Rick7C2, draft #2092 at eb1ba5d47e6d5a35a0a6deb2b7532b4c045865f3.
import { describe, expect, it } from "vitest";
import {
  KIT_FALLBACK_INLINE_STYLE,
  KIT_FALLBACK_STYLE_SHA256,
  securityHeadersFor,
} from "../src/headers";
import { protectKitWorkerResponse } from "../src/kit-worker-response";

const env = { APP_URL: "https://togetherweown.com" };
const get = (path = "/about", headers: Record<string, string> = {}) =>
  new Request(`https://togetherweown.com${path}`, { headers });

describe("protectKitWorkerResponse", () => {
  it("returns a response that already carries every security header untouched", async () => {
    const complete = new Response("x", {
      headers: securityHeadersFor({ path: "/about", method: "GET" }, ""),
    });
    expect(await protectKitWorkerResponse(get(), complete, env)).toBe(complete);
  });

  it("allows only the Cloudflare beacon paths on apex HTML", async () => {
    const headers = new Headers(securityHeadersFor({ path: "/about", method: "GET" }));
    headers.set("content-type", "text/html; charset=UTF-8");
    const originalCsp = headers.get("content-security-policy")!;
    const complete = new Response("<p>x</p>", { headers, status: 202, statusText: "Accepted" });
    complete.headers.append("set-cookie", "a=1");
    complete.headers.append("set-cookie", "b=2");
    const apex = await protectKitWorkerResponse(get(), complete, env);
    expect(originalCsp).toContain("script-src 'self';");
    expect(apex.headers.get("content-security-policy")).toBe(
      originalCsp.replace(
        "script-src 'self';",
        "script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/;",
      ),
    );
    expect(apex.status).toBe(202);
    expect(apex.statusText).toBe("Accepted");
    expect(apex.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(await apex.text()).toBe("<p>x</p>");

    const staging = new Response("<p>x</p>", { headers });
    const stagingUrl = "https://next.togetherweown.com";
    expect(
      await protectKitWorkerResponse(new Request(`${stagingUrl}/about`), staging, {
        APP_URL: stagingUrl,
      }),
    ).toBe(staging);
    expect(staging.headers.get("content-security-policy")).toBe(originalCsp);

    headers.set("content-type", "application/json");
    const api = new Response("{}", { headers });
    expect(await protectKitWorkerResponse(get("/up"), api, env)).toBe(api);
    expect(api.headers.get("content-security-policy")).toBe(originalCsp);
  });

  it.each([
    ["guest homepage", "/"],
    ["event detail", "/e/rum-fixture"],
    ["member profile", "/profile"],
    ["admin events", "/admin/events"],
    ["OAuth failure", "/join/callback?error=access_denied&state=rum-fixture"],
  ])("allows the beacon on %s HTML with the original referrer policy", async (_page, path) => {
    const request = get(path);
    const { pathname, search } = new URL(request.url);
    const security = securityHeadersFor({ path: pathname, method: "GET", search });
    const headers = new Headers(security);
    headers.set("content-type", "text/html");
    const response = await protectKitWorkerResponse(
      request,
      new Response("<p>fixture</p>", { headers }),
      env,
    );
    expect(response.headers.get("content-security-policy")).toContain(
      "script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/;",
    );
    expect(response.headers.get("referrer-policy")).toBe(
      search ? "strict-origin" : "strict-origin-when-cross-origin",
    );
    expect(await response.text()).toBe("<p>fixture</p>");
  });

  it("preserves a document CSP with a different script directive", async () => {
    const headers = new Headers(securityHeadersFor({ path: "/about", method: "GET" }));
    headers.set("content-type", "text/html");
    headers.set("content-security-policy", "script-src-elem 'self'; script-src 'none'");
    const response = new Response("<p>fixture</p>", { headers });
    expect(await protectKitWorkerResponse(get(), response, env)).toBe(response);
    expect(response.headers.get("content-security-policy")).toBe(
      "script-src-elem 'self'; script-src 'none'",
    );
  });

  it("adds the beacon and error reference to a complete HTML error envelope", async () => {
    const headers = new Headers(securityHeadersFor({ path: "/about", method: "GET" }));
    headers.set("content-type", "text/html");
    headers.set("x-request-id", "0123456789abcdef-SJC");
    const ray = "fedcba9876543210-IAD";
    const response = await protectKitWorkerResponse(
      get("/about", { "cf-ray": ray }),
      new Response("<p>fixture</p>", { headers, status: 500 }),
      env,
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBe(ray);
    expect(response.headers.get("content-security-policy")).toContain(
      "https://static.cloudflareinsights.com/beacon.min.js",
    );
  });

  it("keeps both cookies and matches the JSON reference to the header", async () => {
    const bare = new Response("{}", {
      status: 500,
      headers: { "content-type": "application/json" },
    });
    bare.headers.append("set-cookie", "a=1");
    bare.headers.append("set-cookie", "b=2");
    const out = await protectKitWorkerResponse(get(), bare, env);
    expect(out.status).toBe(500);
    expect(out.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(out.headers.get("cache-control")).toBe("private, no-store");
    expect(out.headers.get("x-two-renderer")).toBe("kit");
    expect(out.headers.get("x-request-id")).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(await out.json()).toEqual({ request_id: out.headers.get("x-request-id") });
  });

  it("sends only the origin as Referer when the request URL carries a credential", async () => {
    const bare = new Response("<p>x</p>", { headers: { "content-type": "text/html" } });
    const out = await protectKitWorkerResponse(get("/about?code=fixture"), bare, env);
    expect(out.headers.get("referrer-policy")).toBe("strict-origin");
    const plain = new Response("<p>x</p>", { headers: { "content-type": "text/html" } });
    const clean = await protectKitWorkerResponse(get("/about?q=night"), plain, env);
    expect(clean.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("prefers the edge reference for errors and never echoes a hostile one", async () => {
    const safe = "0123456789abcdef-SJC";
    const bare = new Response("", { status: 500, headers: { "x-request-id": safe } });
    const request = get("/about", { "cf-ray": "fedcba9876543210-IAD" });
    const outWithRay = await protectKitWorkerResponse(request, bare, env);
    expect(outWithRay.headers.get("x-request-id")).toBe("fedcba9876543210-IAD");
    const hostile = new Response("", { status: 500, headers: { "x-request-id": "bad id" } });
    const out = await protectKitWorkerResponse(get("/about", { "cf-ray": safe }), hostile, env);
    expect(out.headers.get("x-request-id")).toBe(safe);
  });

  it("allows the fallback style hash only for the exact fallback document", async () => {
    const html = { "content-type": "text/html" };
    const page = `<style>${KIT_FALLBACK_INLINE_STYLE}</style>`;
    const hit = await protectKitWorkerResponse(
      get(),
      new Response(page, { status: 500, headers: html }),
      env,
    );
    expect(hit.headers.get("content-security-policy")).toContain(KIT_FALLBACK_STYLE_SHA256);
    expect(hit.headers.get("content-security-policy")).toContain(
      "script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/;",
    );
    expect(hit.headers.get("content-type")).toBe("text/html; charset=UTF-8");
    const miss = await protectKitWorkerResponse(
      get(),
      new Response("<p>x</p>", { status: 500, headers: html }),
      env,
    );
    expect(miss.headers.get("content-security-policy")).not.toContain(KIT_FALLBACK_STYLE_SHA256);
    const ok = await protectKitWorkerResponse(
      get(),
      new Response(page, { status: 200, headers: html }),
      env,
    );
    expect(ok.headers.get("content-security-policy")).not.toContain(KIT_FALLBACK_STYLE_SHA256);
  });

  it("serves the restrictive policy when the error body cannot be probed", async () => {
    const response = new Response("x", { status: 500, headers: { "content-type": "text/html" } });
    response.clone = () => {
      throw new TypeError("unreadable");
    };
    const out = await protectKitWorkerResponse(get(), response, env);
    expect(out.headers.get("content-security-policy")).not.toContain(KIT_FALLBACK_STYLE_SHA256);
  });
});
