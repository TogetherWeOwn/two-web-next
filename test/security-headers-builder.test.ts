import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { securityHeadersFor } from "../src/http/secure-headers";
import { fetchApp } from "./helpers/fetch-app";

// TOG-12247: the SvelteKit spike sets headers through securityHeadersFor()
// instead of hono's secureHeaders(). Both must emit the same set, so a page
// moved out of Hono cannot lose or loosen a header. The Hono app stays the
// source of truth: drift in src/index.tsx fails here first.

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/configured",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
};

// Every header hono's secureHeaders() can emit, so a new one in src/index.tsx
// (say COEP or HSTS) shows up as missing from the builder.
const SECURITY_HEADER =
  /^(cross-origin-|origin-agent-cluster$|referrer-policy$|strict-transport-security$|x-content-type-options$|x-dns-prefetch-control$|x-download-options$|x-frame-options$|x-permitted-cross-domain-policies$|x-xss-protection$|content-security-policy|permissions-policy$|reporting-endpoints$|report-to$)/;

const cases: Array<[string, string]> = [
  ["GET", "/"],
  ["GET", "/join"],
  ["HEAD", "/join"],
  ["POST", "/join"],
  ["GET", "/rules"],
  ["GET", "/events/past"],
  ["GET", "/no-such-page"],
  ["POST", "/api/agent-events"],
  ["GET", "/join/callback"],
  ["GET", "/auth/discord/callback"],
  ["GET", "/about?code=fixture"],
];

describe("securityHeadersFor matches hono secureHeaders", () => {
  for (const featured of [undefined, "cdn.example.com, img.example.com"]) {
    for (const [method, path] of cases) {
      it(`${method} ${path} (featured hosts: ${featured ?? "none"})`, async () => {
        const res = await fetchApp(
          new Request(`${env.APP_URL}${path}`, { method, headers: { host: "next.example.test" } }),
          { ...env, FEATURED_IMAGE_HOSTS: featured },
          {} as ExecutionContext,
        );
        const url = new URL(path, env.APP_URL);
        const request = { path: url.pathname, method, search: url.search };
        const expected = securityHeadersFor(request, featured);
        for (const [name, value] of expected) expect(res.headers.get(name), name).toBe(value);
        const emitted = [...res.headers.keys()].filter((name) => SECURITY_HEADER.test(name)).sort();
        expect(emitted).toEqual(expected.map(([name]) => name.toLowerCase()).sort());
      });
    }
  }

  it("sends only the origin from credential URLs, and keeps the default elsewhere", () => {
    const policy = (path: string) =>
      new Map(securityHeadersFor({ path, method: "GET" })).get("Referrer-Policy");
    expect(policy("/auth/steam/callback")).toBe("no-referrer");
    for (const path of ["/join/callback", "/auth/discord/callback"])
      expect(policy(path), path).toBe("strict-origin");
    expect(policy("/join")).toBe("strict-origin-when-cross-origin");
    expect(policy("/auth/discord")).toBe("strict-origin-when-cross-origin");
    for (const path of [
      "/join/callback/",
      "/auth/discord/callback//",
      "/Join/Callback",
      "/join/%63allback",
      "/alerts/stop",
      "/alerts/stop/",
      "/ALERTS/STOP",
      "/alerts/%73top",
    ])
      expect(policy(path), path).toBe("strict-origin");
    const withQuery = (search: string) =>
      new Map(securityHeadersFor({ path: "/", method: "GET", search })).get("Referrer-Policy");
    for (const search of ["?code=c", "?state=s", "?openid.sig=x", "?a=1&code=", "?steam_notice=n"])
      expect(withQuery(search), search).toBe("strict-origin");
    const nested = `?next=${encodeURIComponent("/profile?steam_notice=n")}`;
    expect(withQuery(nested)).toBe("strict-origin");
    expect(withQuery("?next=%2Fprofile")).toBe("strict-origin-when-cross-origin");
    expect(withQuery("?q=night")).toBe("strict-origin-when-cross-origin");
  });

  it("omits referrers from the deals page and sponsored redirects", () => {
    for (const search of ["", "?out=offer&source=hub"]) {
      const headers = securityHeadersFor({ path: "/deals", method: "GET", search });
      expect(new Map(headers).get("Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("frames the Discord widget only on GET/HEAD /join", () => {
    const frameSrc = (path: string, method: string) =>
      /frame-src ([^;]+)/.exec(
        new Map(securityHeadersFor({ path, method })).get("Content-Security-Policy")!,
      )![1];
    expect(frameSrc("/join", "GET")).toBe("https://discord.com/widget");
    expect(frameSrc("/join", "POST")).toBe("'none'");
    expect(frameSrc("/events/past", "GET")).toBe("'none'");
  });
});
