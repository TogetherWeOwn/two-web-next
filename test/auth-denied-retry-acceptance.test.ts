/// <reference types="vite/client" />
// route-inventory: GET /
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it } from "vitest";
import app from "./app";
import { renderHome } from "./helpers/home-page";
import { htmlText } from "./helpers/html-text";
import type { Env } from "../src/env";
import { HOME_NOTICES, applyHomeResponsePolicy } from "../src/home-copy";

const APP_URL = "https://next.example.test";
const INVITE_URL = "https://discord.gg/invite";

const env: Env = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: INVITE_URL,
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
  DISCORD_MODERATOR_ROLE_IDS: "1546777856984481792",
};

const kitMember = {
  userId: "member-1",
  username: "Member",
  avatar: null,
  member: true,
  moderator: false,
};

const NOTICE_RETRY_ANCHOR = /<a\b[^>]*data-testid="notice-retry"[^>]*>([\s\S]*?)<\/a>/g;

function retryAnchors(html: string): string[] {
  return [...html.matchAll(NOTICE_RETRY_ANCHOR)].map((m) => m[0]);
}

function anchorHref(anchor: string): string | null {
  return anchor.match(/href="([^"]*)"/)?.[1] ?? null;
}

function baseData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nowMs: Date.UTC(2030, 6, 19, 12),
    session: null,
    sessionUnavailable: false,
    notice: null,
    joinResult: null,
    inviteUrl: INVITE_URL,
    appUrl: APP_URL,
    counts: { memberCount: null, onlineCount: null, ranks: [] },
    upcomingEvents: [],
    eventsUnavailable: false,
    featured: [],
    imageHosts: "",
    ...overrides,
  };
}

describe("acceptance: signin_denied offers a retry", () => {
  it.each([
    { viewer: "guest", session: null },
    { viewer: "member", session: kitMember },
  ])("?n=signin_denied shows one /auth/discord retry under the notice ($viewer)", ({ session }) => {
    const html = renderHome(baseData({ notice: "signin_denied", session }));
    expect(html).toContain('data-testid="notice"');
    expect(html).toContain(HOME_NOTICES.signin_denied);
    const retries = retryAnchors(html);
    expect(retries).toHaveLength(1);
    expect(anchorHref(retries[0]!)).toBe("/auth/discord");
    expect(htmlText(retries[0]!)).toBe("Try signing in again");
    expect(html.indexOf('data-testid="notice"')).toBeLessThan(
      html.indexOf('data-testid="notice-retry"'),
    );
  });
});

describe("acceptance: signin failure notices still offer a retry", () => {
  it.each([
    { notice: "signin_failed" as const, viewer: "guest", session: null },
    { notice: "signin_failed" as const, viewer: "member", session: kitMember },
    { notice: "signin_unavailable" as const, viewer: "guest", session: null },
    { notice: "signin_unavailable" as const, viewer: "member", session: kitMember },
    { notice: "signout_incomplete" as const, viewer: "guest", session: null },
  ])("Kit ?n=$notice keeps its retry ($viewer)", ({ notice, session }) => {
    const html = renderHome(baseData({ notice, session }));
    const retries = retryAnchors(html);
    expect(retries).toHaveLength(1);
    expect(anchorHref(retries[0]!)).toBe("/auth/discord");
    expect(htmlText(retries[0]!)).toBe("Try signing in again");
  });
});

describe("acceptance: other notices gain no retry", () => {
  it.each(["joined", "already_member"] as const)(
    "Kit ?n=%s renders its sentence with no retry",
    (notice) => {
      const html = renderHome(baseData({ notice }));
      expect(html).toContain('data-testid="notice"');
      expect(html).toContain(HOME_NOTICES[notice]);
      expect(html).not.toContain('data-testid="notice-retry"');
    },
  );

  it.each([
    { viewer: "guest", session: null },
    { viewer: "member", session: kitMember },
  ])("Kit ?n=join_failed keeps its invite link and gains no retry ($viewer)", ({ session }) => {
    const html = renderHome(baseData({ notice: "join_failed", session }));
    expect(html).toContain(HOME_NOTICES.join_failed);
    expect(html).toContain("Join with an invite link instead");
    expect(html).toMatch(/href="\/join">Join with an invite link instead/);
    expect(html).not.toContain('data-testid="notice-retry"');
  });

  it("Kit plain home (no notice) gains no retry", () => {
    const html = renderHome(baseData({ notice: null }));
    expect(html).not.toContain('data-testid="notice-retry"');
  });
});

describe("acceptance: notice copy is byte-identical, no new kinds", () => {
  it("pins every sentence at the shared source (no copy rewrite)", () => {
    expect({ ...HOME_NOTICES }).toEqual({
      joined: "You're in. Welcome to the TWO Discord.",
      already_member: "Signed in. You're already in the TWO Discord.",
      join_failed:
        "Signed in, but we couldn't add you to the Discord automatically. Use the invite link below.",
      signin_failed: "Discord sign-in didn't complete. Please try again.",
      signin_denied:
        "You cancelled the Discord sign-in, so we didn't sign you in. Nothing changed — try again whenever you like.",
      signin_unavailable:
        "Discord did not answer just now, so we could not sign you in. This is on Discord, not you — please try again in a minute.",
      signout_incomplete:
        "This browser was already signed out, so we couldn't sign out your other devices. Sign in again to sign them out.",
    });
    expect(Object.keys(HOME_NOTICES).sort()).toEqual(
      [
        "already_member",
        "join_failed",
        "joined",
        "signin_denied",
        "signin_failed",
        "signin_unavailable",
        "signout_incomplete",
      ].sort(),
    );
  });

  it("pins the retry bytes Kit must emit", () => {
    const kit = retryAnchors(renderHome(baseData({ notice: "signin_failed" })))[0]!;
    expect(kit).toBe('<a href="/auth/discord" data-testid="notice-retry">Try signing in again</a>');
  });
});

describe("acceptance: / cache policy", () => {
  it.each(["signin_denied", "signin_failed", "signin_unavailable", "joined"] as const)(
    "GET /?n=%s stays private, no-store",
    async (n) => {
      const res = await app.request(`/?n=${n}`, {}, env);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    },
  );

  it("GET / (plain) stays private, no-store", async () => {
    const res = await app.request("/", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each(["signin_denied", "signin_failed", "signin_unavailable", "joined", null] as const)(
    "Kit response policy for ?n=%s stays private, no-store",
    (noticeRaw) => {
      const headers: Record<string, string> = {};
      const out = applyHomeResponsePolicy({
        locals: {},
        noticeRaw,
        method: "GET",
        cookieName: "test-flash",
        cookies: { delete: () => {} },
        setHeaders: (values) => Object.assign(headers, values),
      });
      expect(headers["cache-control"]).toBe("private, no-store");
      expect(out.notice).toBe(noticeRaw);
    },
  );
});

describe("acceptance: / no-JS contract", () => {
  it("Kit home stays server-rendered", () => {
    const load = readFileSync(
      new NodeURL("../web/src/routes/+page.server.ts", import.meta.url),
      "utf8",
    );
    expect(load).toContain("export const csr = false");
  });

  it("GET /?n=signin_denied carries the retry in the raw body", async () => {
    const html = await (await app.request("/?n=signin_denied", {}, env)).text();
    const retries = retryAnchors(html);
    expect(retries).toHaveLength(1);
    expect(anchorHref(retries[0]!)).toBe("/auth/discord");
  });

  it("GET /?n=signin_failed carries the retry in the raw body", async () => {
    const html = await (await app.request("/?n=signin_failed", {}, env)).text();
    expect(retryAnchors(html)).toHaveLength(1);
  });

  it("home ships no executable scripts", async () => {
    const html = await (await app.request("/?n=signin_denied", {}, env)).text();
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    for (const tag of scripts) {
      expect(tag).toContain("application/ld+json");
    }
  });

  it("Kit SSR ships no executable scripts", () => {
    const html = renderHome(baseData({ notice: "signin_denied" }));
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    for (const tag of scripts) {
      expect(tag).toContain("application/ld+json");
    }
  });
});
