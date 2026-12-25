import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "./app";
import { withoutSvelteMarkers } from "./helpers/html-text";
import type { Env } from "../src/env";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import { renderPolicyPage } from "../src/privacy";

const paths = ["/about", "/faq", "/rules", "/privacy", "/join"] as const;
const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_BOT_TOKEN: "fixture",
  SESSION_SECRET: "fixture-secret-longer-than-32-bytes",
  RULES_LAST_UPDATED: "2026-09-01",
};

beforeEach(() =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({})),
  ),
);
afterEach(() => {
  for (const [url] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/widget.json`);
  }
  vi.unstubAllGlobals();
});

it.each(paths)(
  "%s shares the base theme without reading any database or session binding",
  async (path) => {
    const policy = path === "/privacy";
    const readStore = vi.fn(() => {
      throw new Error("static leaves must not read persistence");
    });
    const noDbEnv = { ...env };
    for (const key of [
      "DATABASE_URL",
      "DB",
      "AGENT_DB",
      "SESSION_STORE",
      "ROSTER_STORE",
      "JOIN_DEPS",
    ]) {
      Object.defineProperty(noDbEnv, key, { get: readStore });
    }
    const response = await app.request(
      path,
      { headers: { cookie: "__Host-two_session=forged" } },
      noDbEnv,
    );
    expect(response.status).toBe(200);
    expect(readStore).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toHaveLength(0);
    const html = withoutSvelteMarkers(await response.text());
    expect(html).toMatch(/<div class="ember-shell base-theme\b[^"]*"[^>]*>\s*<a class="skip-link"/);
    expect(html).toContain(
      `data-theme="${policy ? "policy" : path === "/join" ? "join" : "content"}"`,
    );
    if (policy) expect(html).toContain('rel="stylesheet" href="/policy.css"');
    if (path === "/join") expect(html).toContain('<div class="ember-join');
    else expect(fetch).not.toHaveBeenCalled();
    expect(html).toContain('rel="stylesheet" href="/theme.css"');
    expect(html).toContain('rel="stylesheet" href="/_app/ember-shell.css"');
    expect(html).not.toContain("<style>");
    expect(html).toContain('href="/fonts/mona-sans-latin-wght.woff2" as="font"');
    expect(html).toContain('<header class="ember-top" data-kit-site-header');
    expect(html).toContain('src="/logo.svg" width="130" height="36"');
    expect(html).toContain('aria-label="Primary"');
    expect(html).toContain('aria-label="Footer"');
    expect(html).toContain(`<link rel="canonical" href="${env.APP_URL}${path}"`);
    expect(html).not.toContain('<meta name="robots"');
    expect(html.match(/<script\b[^>]*>/gi) ?? []).toEqual(
      path === "/join" ? ['<script src="/islands/join-widget.js" defer>'] : [],
    );
    expect(html).not.toContain('action="/logout"');
    if (path !== "/join") {
      expect(html).toContain('class="content-page"');
      expect(html).toContain(`<a href="${path}" aria-current="page">`);
      expect(html).not.toContain("<iframe");
      expect(response.headers.get("content-security-policy")).toContain("frame-src 'none'");
    }
  },
);

it("keeps versioned privacy HTML and the rules date unchanged inside the content shell", async () => {
  const privacy = withoutSvelteMarkers(await (await app.request("/privacy", {}, env)).text());
  expect(privacy).toContain(
    `data-testid="privacy-policy">${renderPolicyPage(POLICY_MARKDOWN, "privacy-heading")}</article>`,
  );
  expect(privacy).toContain('<h1 id="privacy-heading">Privacy Policy</h1>');
  const rules = await (await app.request("/rules", {}, env)).text();
  expect(rules).toContain('<time datetime="2026-09-01">1 September 2026</time>');
  expect(rules.match(/<li class="card">/g)).toHaveLength(5);
});

it("/faq skips rendering offscreen sections until scrolled near (LCP)", async () => {
  const html = await (await app.request("/faq", {}, env)).text();
  expect(html).toContain('rel="stylesheet" href="/theme.css"');
  expect(withoutSvelteMarkers(html)).toContain('data-testid="faq-list"><section');
  const style = readFileSync(new URL("../public/theme.css", import.meta.url), "utf8");
  expect(style).toMatch(
    /\[data-testid=["']?faq-list["']?\]>section\s*\{[^}]*content-visibility:\s*auto/,
  );
  expect(style).toMatch(
    /\[data-testid=["']?faq-list["']?\]>section\s*\{[^}]*contain-intrinsic-size:\s*auto 20rem/,
  );
});

it("keeps the join targets, guarded return path, widget and fallback in the auth layout", async () => {
  const next = "/events?month=2026-10";
  const html = await (await app.request(`/join?next=${encodeURIComponent(next)}`, {}, env)).text();
  expect(html).toContain(
    `href="/auth/discord?next=${encodeURIComponent(next)}" data-testid="signin" aria-label="Sign in with Discord"`,
  );
  expect(html).toContain(`href="/join/discord?next=${encodeURIComponent(next)}"`);
  expect(html).toContain('href="https://discord.gg/fixture" data-testid="join-invite"');
  expect(html).toContain('data-testid="join-widget-load"');
  expect(html).toContain('<script src="/islands/join-widget.js" defer></script>');
  expect(html).not.toContain("<iframe");
  const fallback = await (
    await app.request("/join?next=https://evil.test", {}, { ...env, DISCORD_GUILD_ID: "unset" })
  ).text();
  expect(fallback).toContain('href="/join/discord"');
  expect(fallback).toContain(
    "Live server preview is unavailable — the join button above still works.",
  );
  expect(fallback).not.toContain("<iframe");
});

it.each(["/events"])(
  "%s is not a static leaf: without a database it fails closed",
  async (path) => {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).not.toContain("content-theme");
    expect(html).toContain('id="error-heading"');
    expect(html).toContain("We will be right back");
  },
);
