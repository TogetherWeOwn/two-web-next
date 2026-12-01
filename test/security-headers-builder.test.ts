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
  // Excluded from the Web Analytics beacon allowance on both renderers.
  ["GET", "/privacy"],
  ["GET", "/join/callback"],
  // Malformed encoding: Hono decides on the raw pathname, so both fail closed.
  ["GET", "/missing/%%34%31"],
  ["GET", "/no-such-page"],
  ["POST", "/api/agent-events"],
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
        const expected = securityHeadersFor({ path, method }, featured);
        for (const [name, value] of expected) expect(res.headers.get(name), name).toBe(value);
        const emitted = [...res.headers.keys()].filter((name) => SECURITY_HEADER.test(name)).sort();
        expect(emitted).toEqual(expected.map(([name]) => name.toLowerCase()).sort());
      });
    }
  }

  it("frames the Discord widget only on GET/HEAD /join", () => {
    const frameSrc = (path: string, method: string) =>
      /frame-src ([^;]+)/.exec(
        new Map(securityHeadersFor({ path, method })).get("Content-Security-Policy")!,
      )![1];
    expect(frameSrc("/join", "GET")).toBe("https://discord.com/widget");
    expect(frameSrc("/join", "POST")).toBe("'none'");
    expect(frameSrc("/events/past", "GET")).toBe("'none'");
  });

  it("allows only the Cloudflare Web Analytics beacon paths, outside excluded pages", () => {
    const scriptSrc = (path: string) =>
      /script-src ([^;]+)/.exec(
        new Map(securityHeadersFor({ path, method: "GET" })).get("Content-Security-Policy")!,
      )![1];
    const beacon =
      "'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/";
    for (const path of ["/", "/events", "/e/01J00000000000000000000001", "/join", "/about"]) {
      expect(scriptSrc(path), path).toBe(beacon);
    }
    for (const path of [
      "/admin",
      "/admin/events/new",
      "/members",
      "/members/someone",
      "/profile",
      "/auth/discord/callback",
      "/privacy",
      "/join/callback",
      "/join/discord",
    ]) {
      expect(scriptSrc(path), path).toBe("'self'");
    }
    // Fail closed: plain prefixes after decoding, case folding and slash collapsing.
    for (const path of [
      "/privacy-history",
      "/%61dmin",
      "/ADMIN/events",
      "//members/x",
      "/%E0%A4%A",
    ]) {
      expect(scriptSrc(path), path).toBe("'self'");
    }
    // connect-src stays same-origin: the beacon reports to /cdn-cgi/rum on this site.
    expect(
      new Map(securityHeadersFor({ path: "/", method: "GET" })).get("Content-Security-Policy"),
    ).toContain("connect-src 'self';");
  });
});
