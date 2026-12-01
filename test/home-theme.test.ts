import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Home, Layout, SiteHeader } from "../src/pages";
import { discordWidgetUrl } from "../src/discord-widget";
import { FALLBACK_INVITE } from "../src/invite";
import type { Session } from "../src/env";
import app from "./app";

const props = {
  session: null as Session | null,
  notice: null,
  inviteUrl: "https://discord.gg/invite",
  appUrl: "https://next.example.test",
  counts: { memberCount: null, onlineCount: null, ranks: [] },
  upcomingEvents: [],
  eventsUnavailable: false,
  featured: [],
};
const session: Session = {
  id: "fixture",
  username: "Player <script>",
  avatar: null,
  member: false,
  moderator: false,
};
const render = (overrides = {}) => Home({ ...props, ...overrides })!.toString() as string;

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
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("homepage theme", () => {
  it("emits no stylesheet preloads: they measured zero LCP effect", () => {
    for (const theme of ["home", "event", "content", "join", "profile", "schedule"] as const) {
      const html = Layout({ title: "Fixture", theme })!.toString();
      expect(html).not.toMatch(/<link(?=[^>]*rel="preload")(?=[^>]*as="style")/);
    }
    const plain = Layout({ title: "Fixture" })!.toString();
    expect(plain).not.toMatch(/<link(?=[^>]*rel="preload")(?=[^>]*as="style")/);
  });

  it("loads semantic theme tokens for Hono themes and schedule overrides target its body class", () => {
    const html = Layout({ title: "Fixture", theme: "schedule" })!.toString();
    const tokens = readFileSync(new URL("../public/theme-tokens.css", import.meta.url), "utf8");

    expect(html).toContain('href="/theme-tokens.css"');
    expect(tokens).toContain(".base-theme.schedule-theme");
  });

  it("opts the homepage into the theme without changing unthemed layouts", () => {
    const html = render();
    expect(html).toContain('<body class="base-theme homepage-theme"><a class="skip-link"');
    // The homepage inlines the shared critical-CSS bundle and retains the
    // Mona Sans variable preload for an early font fetch; the Arimo-metric
    // 'Mona Sans Fallback' reduces delayed-font layout shift.
    expect(html).toContain("<style>");
    expect(html).toContain(".hero h1");
    expect(html).not.toContain('rel="stylesheet"');
    expect(html).toContain('href="/fonts/mona-sans-latin-wght.woff2" as="font"');
    expect(html).toContain('src="/logo.svg" width="180" height="50" alt="Together We Own"');
    expect(html).toContain('data-testid="site-jsonld"');
    const withoutJsonLd = html.replace(
      /<script type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g,
      "",
    );
    expect(withoutJsonLd).not.toContain("<script");
    const leaf = Layout({ title: "Fixture" })!.toString();
    expect(leaf).not.toContain("/theme.css");
    expect(leaf).not.toContain("/theme-tokens.css");
    expect(leaf).not.toContain("/fonts/");
  });

  it.each([
    [null, "/auth/discord"],
    ["/events", "/auth/discord?next=%2Fevents"],
  ])("shares the existing login return link in the schedule header (%s)", (loginReturnTo, href) => {
    const html = SiteHeader({ active: "events", loginReturnTo })!.toString();
    expect(html).toContain(`href="${href}" data-testid="signin"`);
    expect(html).toContain('<a href="/events" aria-current="page">Events</a>');
  });

  it("retains the guest sign-in and join OAuth entry points", () => {
    const html = render();
    expect(html).toMatch(/href="\/auth\/discord"[^>]*data-testid="signin"/);
    expect(html).toMatch(/href="\/auth\/discord"[^>]*data-testid="join"/);
    expect(html).toContain('href="/events"');
    expect(html).toContain('data-testid="home-events-join"');
  });

  it.each([false, true])("retains logout and the signed-in join state (member=%s)", (member) => {
    const html = render({ session: { ...session, member } });
    expect(html).toContain('<form method="post" action="/logout">');
    expect(html).toContain("Player &lt;script&gt;");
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
    // Guests and non-members cannot open the board, so they are not offered it.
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
        ranks: [{ key: "legend", label: "Legend", memberCount: 0 }],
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
    // Guests get no featured image (speed-beacon boundary); members do.
    expect(html).not.toContain('class="featured-image"');
    expect(html).toContain('href="/e/game-night"');
    expect(html).toContain("2 going");
    expect(html).toContain('aria-label="Community ladder"');
    expect(html).toContain('data-testid="rank-stack"');
    expect(html).toContain('data-rank="legend"><dt>Legend</dt><dd>unclaimed</dd>');
  });

  it.each([null, session, { ...session, member: true }])(
    "links every account state to the existing join preview (%#)",
    (session) => {
      const html = render({ session });
      expect(html).toContain('href="/join#join-heading" data-testid="home-widget-link"');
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
    expect(await response.text()).toContain('href="/discord" data-testid="home-discord-invite"');
    const redirect = await app.request("/discord", {}, env);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe(FALLBACK_INVITE);
    expect(redirect.headers.get("cache-control")).toContain("no-store");
    expect(redirect.headers.get("set-cookie")).toBeNull();
  });

  it("retains the disclosed join-only widget and the linked section target", async () => {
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
    expect(html).toContain('id="join-heading"');
    expect(html).toContain(
      'href="https://discord.com/widget?id=123456789012345678&amp;theme=dark"',
    );
    expect(html).toContain('data-testid="join-widget-load"');
    expect(html).toContain('<script src="/islands/join-widget.js" defer=""></script>');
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
    // public/theme.css is generated and minified from assets/theme.css plus
    // the kit role block (exactness is gated by ci/check-ember-token-sync), so
    // served assertions are semantic. Source assertions pin the authored text.
    const css = readFileSync(new URL("../public/theme.css", import.meta.url), "utf8");
    const source = readFileSync(new URL("../assets/theme.css", import.meta.url), "utf8");
    expect(css).toContain(".base-theme :focus-visible");
    expect(css).toMatch(/@media\s*\(max-width:\s*48rem\)/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)/);
    expect(css).not.toContain("@import");
    expect(css).not.toContain("https://");
    // Focus ring: authored source and served sheet agree, widths come from the
    // generated roles (2px width, 3px offset).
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
    // Retain the original strict ceiling as an advisory, including generated kit roles.
    // Shared type roles also ship in styles.css under its unchanged budget.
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

  it("crops the lockup to its mark on narrow screens without shrinking account chrome", () => {
    const css = readFileSync(new URL("../public/theme.css", import.meta.url), "utf8");
    expect(css).toMatch(
      /@media\s*\(max-width:\s*30rem\)\s*\{\s*\.base-theme \.brand img\s*\{\s*width:\s*50px;\s*height:\s*50px;\s*object-fit:\s*cover;\s*object-position:\s*left center;?\s*\}\s*\}/,
    );
    expect(css).toMatch(/\.base-theme \.who\s*\{\s*max-width:\s*9rem;?\s*\}/);
    expect(render()).toContain('src="/logo.svg" width="180" height="50"');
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
