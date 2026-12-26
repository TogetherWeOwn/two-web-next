import { parse } from "parse5";
import { attr, elements } from "./helpers/kit-edit-controls";
import { renderHome } from "./helpers/home-page";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discordWidgetUrl } from "../src/discord-widget";
import { FALLBACK_INVITE } from "../src/invite";
import type { KitSession } from "../src/kit-session";
import app from "./app";

const props = {
  session: null as KitSession | null,
  notice: null,
  inviteUrl: "https://discord.gg/invite",
  appUrl: "https://next.example.test",
  counts: { memberCount: null, onlineCount: null, ranks: [] },
  upcomingEvents: [],
  eventsUnavailable: false,
  featured: [],
};
const session: KitSession = {
  userId: "100000000000000042",
  username: "Player <script>",
  avatar: null,
  member: false,
  moderator: false,
};

const render = (overrides = {}) => renderHome({ ...props, ...overrides });

const THEME_CEILING = 13000;
function reportThemeSize(css: string) {
  const bytes = Buffer.byteLength(css, "utf8");
  const overage = Math.max(0, bytes - THEME_CEILING);
  const detail = `shared theme: ${bytes} bytes, ceiling ${THEME_CEILING} bytes, overage ${overage} bytes`;
  console.log(bytes >= THEME_CEILING ? `::warning::${detail} (advisory)` : detail);
}

beforeEach(() =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("theme tests must remain offline");
    }),
  ),
);
afterEach(() => {
  for (const [url] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe("https://discord.com/api/v10/guilds/123456789012345678/widget.json");
  }
  vi.unstubAllGlobals();
});

describe("homepage theme", () => {
  it("keeps the home theme, skip link and JSON-LD without additional scripts", () => {
    const html = render();
    expect(html).toMatch(
      /class="ember-shell base-theme homepage-theme"[^>]*>\s*<a class="skip-link"/,
    );
    expect(html).toContain('href="/" aria-label="Together We Own homepage" aria-current="page"');
    expect(html).toContain('src="/logo.svg" width="130" height="36" alt=""');
    const scripts = elements(parse(html)).filter((element) => element.tagName === "script");
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.attrs).toEqual([
      { name: "type", value: "application/ld+json" },
      { name: "data-testid", value: "site-jsonld" },
    ]);
  });

  it("keeps guest sign-in on Discord and sends the join action to /join", () => {
    const html = render();
    expect(html).toMatch(/href="\/auth\/discord"[^>]*data-testid="signin"/);
    expect(html).toMatch(/href="\/join"[^>]*data-testid="join"/);
    expect(html).toContain('href="/events"');
    expect(html).toMatch(/href="\/join"[^>]*data-testid="home-events-empty-link"/);
    expect(html).not.toContain('data-testid="home-events-join"');
  });

  it.each([false, true])("retains logout and the signed-in join state (member=%s)", (member) => {
    const html = render({ session: { ...session, member } });
    expect(html).toContain('<form method="post" action="/logout">');
    expect(html).toContain("Player &lt;script>");
    expect(html).not.toContain('data-testid="signin"');
    expect(html).not.toContain('data-testid="home-events-join"');
    expect(html.includes('data-testid="join"')).toBe(!member);
    if (member) expect(html).toContain('href="https://discord.gg/invite">Open Discord');
  });

  it.each([
    ["guest", null],
    ["signed-in non-member", session],
    ["member", { ...session, member: true }],
  ] as const)("offers the member board link to members only (%s)", (_viewer, viewer) => {
    const nav = render({ session: viewer }).match(
      /<nav[^>]*aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/,
    );
    expect(nav).not.toBeNull();
    expect(nav![1]!.includes('href="/leaderboards/members"')).toBe(viewer?.member === true);
  });

  it.each(["joined", "already_member", "join_failed", "signin_failed"])(
    "retains the %s status and invite recovery",
    (notice) => {
      const html = render({ notice });
      expect(html).toContain('role="status" data-testid="notice"');
      if (notice === "join_failed") expect(html).toContain("Join with an invite link instead");
    },
  );

  it("keeps data and image policy inside the themed layout", () => {
    const html = render({
      counts: {
        memberCount: 57,
        onlineCount: 8,
        ranks: [{ key: "member", label: "Member", memberCount: 0 }],
      },
      countsSnapshot: {
        memberCount: 57,
        onlineCount: 8,
        observedAt: "2030-07-04T18:00:00Z",
        stale: false,
      },
      featured: [
        {
          id: 1,
          title: "Community update",
          body: "Fixture content",
          url: "/events",
          imageUrl: "/logo.svg",
          imageAlt: "TWO",
        },
      ],
      upcomingEvents: [
        {
          source: "canonical",
          eventKey: "game-night",
          title: "Co-op evening",
          startsAt: new Date("2030-07-04T19:00:00Z"),
          timezone: "UTC",
          location: "Voice lobby",
          goingCount: 2,
          capacity: null,
        },
      ],
    });
    expect(html).toContain("<strong>57</strong> members");
    expect(html).toContain("<strong>8</strong> online");
    expect(html).toContain('data-testid="featured-item"');
    expect(html).toContain('src="/logo.svg" alt="TWO" width="640" height="360" loading="lazy"');
    expect(html).toContain('href="/e/game-night"');
    expect(html).toContain("2 going");
    expect(html).toContain('aria-label="Community ladder"');
    expect(html).toContain('data-testid="rank-stack"');
    expect(html).toMatch(/data-rank="member">\s*<dt>Member<\/dt>\s*<dd>0<\/dd>/);
  });

  it.each([null, session, { ...session, member: true }])(
    "offers the join preview only to guests and non-members (%#)",
    (session) => {
      const html = render({ session });
      expect(html.includes('href="/join#join-heading" data-testid="home-widget-link"')).toBe(
        !session?.member,
      );
      expect(html).not.toContain("<iframe");
      expect(html).not.toContain("https://discord.com/widget");
    },
  );

  it.each([
    "",
    "javascript:alert(1)",
    "http://discord.gg/invite",
    "https://invalid.example/invite",
  ])("routes the new invite fallback through normalization (%s)", async (inviteUrl) => {
    const env = {
      APP_URL: props.appUrl,
      DISCORD_GUILD_ID: "123456789012345678",
      DISCORD_INVITE_URL: inviteUrl,
      DISCORD_CLIENT_ID: "fixture",
      DISCORD_CLIENT_SECRET: "fixture",
      DISCORD_BOT_TOKEN: "fixture",
      SESSION_SECRET: "fixture-secret-longer-than-32-bytes",
    };
    const response = await app.request("/", {}, env);
    const html = await response.text();
    expect(html).toContain('href="/join" data-testid="join-band-join"');
    if (inviteUrl) expect(html).not.toContain(inviteUrl);
    const redirect = await app.request("/discord", {}, env);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe(FALLBACK_INVITE);
    expect(redirect.headers.get("cache-control")).toContain("no-store");
    expect(redirect.headers.get("set-cookie")).toBeNull();
  });

  it("retains the disclosed join-only widget and the linked section target", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}));
    const response = await app.request(
      "/join",
      {},
      {
        APP_URL: props.appUrl,
        DISCORD_GUILD_ID: "123456789012345678",
        DISCORD_INVITE_URL: props.inviteUrl,
        DISCORD_CLIENT_ID: "fixture",
        DISCORD_CLIENT_SECRET: "fixture",
        DISCORD_BOT_TOKEN: "fixture",
        SESSION_SECRET: "fixture-secret-longer-than-32-bytes",
      },
    );
    const html = await response.text();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(html).toContain('id="join-heading"');
    expect(html).toContain(
      'href="https://discord.com/widget?id=123456789012345678&amp;theme=dark"',
    );
    expect(html).toContain('data-testid="join-widget-load"');
    expect(html).toContain('<script src="/islands/join-widget.js" defer></script>');
    expect(html).not.toContain("<iframe");
  });

  it.each([undefined, "guild", "123", "1234567890&evil=1", "https://evil.test"])(
    "rejects invalid widget identifiers (%s)",
    (id) => {
      expect(discordWidgetUrl(id)).toBeNull();
    },
  );

  it("allows only self fonts and keeps the homepage frame policy closed", async () => {
    const response = await app.request(
      "/",
      {},
      {
        APP_URL: "https://next.example.test",
        DISCORD_GUILD_ID: "123456789012345678",
        DISCORD_INVITE_URL: props.inviteUrl,
        DISCORD_CLIENT_ID: "fixture",
        DISCORD_CLIENT_SECRET: "fixture",
        DISCORD_BOT_TOKEN: "fixture",
        SESSION_SECRET: "fixture-secret-longer-than-32-bytes",
      },
    );
    const csp = response.headers.get("content-security-policy")!;
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("frame-src 'none';");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("*");
    const html = await response.text();
    expect(html).toContain('data-testid="home-widget-link"');
    expect(html).not.toContain("<iframe");
  });

  it("keeps the responsive, focus and reduced-motion rules external and compact", () => {
    const css = readFileSync(new URL("../public/theme.css", import.meta.url), "utf8");
    const source = readFileSync(new URL("../assets/theme.css", import.meta.url), "utf8");
    expect(css).toContain(".base-theme :focus-visible");
    expect(css).toMatch(/@media\s*\(max-width:\s*48rem\)/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)/);
    expect(css).not.toContain("@import");
    expect(css).not.toContain("https://");
    expect(source).toMatch(
      /\.base-theme :focus-visible\s*\{\s*outline:\s*var\(--focus-width\) solid var\(--focus-ring\);\s*outline-offset:\s*var\(--focus-offset\);/,
    );
    expect(css).toMatch(
      /\.base-theme :focus-visible\s*\{\s*outline:\s*var\(--focus-width\) solid var\(--focus-ring\);\s*outline-offset:\s*var\(--focus-offset\);?\s*\}/,
    );
    const tokens = readFileSync(new URL("../public/theme-tokens.css", import.meta.url), "utf8");
    expect(tokens).toMatch(/--focus-width:\s*2px/);
    expect(tokens).toMatch(/--focus-offset:\s*3px/);
    expect(source).not.toContain("@import");
    expect(source).not.toContain("https://");
    reportThemeSize(css);
  });

  it("reports shared theme byte counts and advisory overages truthfully", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      reportThemeSize("é".repeat(6499));
      reportThemeSize("a".repeat(13000));
      expect(() => reportThemeSize("é".repeat(6501))).not.toThrow();
      expect(log.mock.calls).toEqual([
        ["shared theme: 12998 bytes, ceiling 13000 bytes, overage 0 bytes"],
        ["::warning::shared theme: 13000 bytes, ceiling 13000 bytes, overage 0 bytes (advisory)"],
        ["::warning::shared theme: 13002 bytes, ceiling 13000 bytes, overage 2 bytes (advisory)"],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps the logo and account controls accessible in the narrow-screen menu", () => {
    const css = readFileSync(new URL("../web/src/lib/ember-shell.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.ember-logo img\s*\{[^}]*height:\s*36px/);
    expect(css).toMatch(/\.ember-who\s*\{[^}]*max-width:\s*14rem/);
    const mobile = css.slice(css.indexOf("@media (width <= 980px)"));
    // Without this, a long name widens the page instead of ending in dots.
    const wide = css.slice(
      css.indexOf("@media (width > 980px)"),
      css.indexOf("@media (width <= 980px)"),
    );
    expect(wide).toMatch(/\.ember-account\s*\{[^}]*min-width:\s*0/);
    expect(mobile).toMatch(/\.ember-menu-button\s*\{[^}]*width: 40px;\s*height: 40px/);
    expect(mobile).toMatch(/\.ember-account > a[^}]*button\)\s*\{[^}]*min-height: 48px/);
    const html = render({ session: { ...session, member: true } });
    expect(html).toContain('src="/logo.svg" width="130" height="36"');
    expect(html).toContain('popovertarget="site-menu" aria-label="Menu"');
    const menu = elements(parse(html)).find((node) => attr(node, "id") === "site-menu")!;
    expect(attr(menu, "popover")).toBeDefined();
    const account = elements(menu).find((node) => attr(node, "aria-label") === "Account")!;
    expect(elements(account).map((node) => attr(node, "href"))).toContain("/profile");
  });

  it("uses the kit hover and on-accent roles for the primary button", () => {
    const css = readFileSync(new URL("../public/theme.css", import.meta.url), "utf8");
    const hovers = css.match(/\.base-theme \.btn:hover\s*\{[^}]*\}/g) ?? [];
    expect(hovers).toHaveLength(1);
    expect(hovers[0]).toContain("var(--accent-hi)");
    expect(hovers[0]).toContain("var(--on-accent)");
    expect(hovers[0]).not.toContain("filter:");
    const rests = css.match(/\.base-theme \.btn\s*\{[^}]*\}/g) ?? [];
    expect(rests.length).toBeGreaterThanOrEqual(1);
    for (const rest of rests) {
      expect(rest).not.toContain("brightness");
    }
  });
});
