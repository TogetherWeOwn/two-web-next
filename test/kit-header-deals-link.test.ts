import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FALLBACK_RANKS, HOME_JOIN_RESULT_COPY, HOME_NOTICES, JOIN_INTRO } from "../src/home-copy";
import type { Env } from "../src/env";
import { discordEventsSource } from "../src/events/discord-transients";
import { loadEventsPage } from "../src/kit-events";
import {
  GAME_ORIGIN,
  gameRecoveryFixture,
  renderKitEvents,
} from "./helpers/calendar-game-recovery";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

// The deploy-wide deals bit reaches the header the way it reaches the footers:
// root layout data -> provideDealsLink -> dealsLink(). These renders prove the
// Game deals link follows that bit in both header variants, and that the flag-off
// header markup is identical to a header rendered with no layout at all. SSR
// hydration comments (<!--[0--> and friends) only record which {#if} branch
// ran, so they are stripped before markup is compared.

const ON = { requestId: undefined, restoredWrite: false, dealsLinked: true };
const OFF = { requestId: undefined, restoredWrite: false };

let renderHeader: RenderPage;
let renderError: RenderPage;
let renderHome: RenderPage;
let cleanups: Array<() => void> = [];

beforeAll(async () => {
  const header = await createKitSsrRenderer("test/fixtures/kit-header-deals.svelte");
  const error = await createKitSsrRenderer("test/fixtures/kit-header-deals-error.svelte");
  renderHeader = header.renderPage;
  const home = await createKitSsrRenderer("test/fixtures/kit-header-deals-home.svelte");
  renderError = error.renderPage;
  renderHome = home.renderPage;
  cleanups = [header.cleanup, error.cleanup, home.cleanup];
});

afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

// Split on whole comments (rather than replacing) so no partial "<!--" can survive.
const markup = (html: string) => html.split(/<!--[\s\S]*?-->/).join("");

type Link = { href: string; text: string; current: string | null };

function primaryNav(html: string): { markup: string; links: Link[] } {
  const nav = html.match(/<nav\b[^>]*aria-label="Primary"[^>]*>[\s\S]*?<\/nav>/)?.[0];
  if (!nav) throw new Error("Primary nav not rendered");
  const links = [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(
    ([, attrs = "", inner = ""]) => ({
      href: attrs.match(/\bhref="([^"]*)"/)?.[1] ?? "",
      text: inner
        .split(/<[^>]*>/)
        .join("")
        .trim(),
      current: attrs.match(/\baria-current="([^"]*)"/)?.[1] ?? null,
    }),
  );
  return { markup: nav, links };
}

const variants = [
  { name: "classic header", header: {}, board: "Leaderboard" },
  { name: "ember header", header: { ember: true }, board: "Ladder" },
] as const;

describe.each(variants)("$name deals link", ({ header, board }) => {
  it("adds Game deals to the Primary nav when the layout enables it, once, inside the menu sheet", () => {
    const html = renderHeader(ON, { header });
    const { links } = primaryNav(html);
    expect(links.filter((link) => link.href === "/deals")).toEqual([
      { href: "/deals", text: "Game deals", current: null },
    ]);
    expect(html.match(/href="\/deals"/g)).toHaveLength(1);
    // Inside the menu sheet: after the toggle and the sheet's opening tag, before its close link.
    const at = html.indexOf('href="/deals"');
    expect(html.indexOf('class="menu-toggle"')).toBeLessThan(
      html.indexOf('<div class="menu-sheet"'),
    );
    expect(html.indexOf('<div class="menu-sheet"')).toBeLessThan(at);
    expect(at).toBeLessThan(html.indexOf('class="menu-close"'));
  });

  it("keeps keyboard order: Home, Events, member board, Game deals, About (ember only)", () => {
    const labels = (data: unknown, props: Record<string, unknown>) =>
      primaryNav(
        renderHeader(data as Record<string, unknown>, { header: { ...header, ...props } }),
      ).links.map((link) => link.text);
    const tail = "ember" in header ? ["Game deals", "About"] : ["Game deals"];
    expect(labels(ON, {})).toEqual(["Home", "Events", ...tail]);
    expect(labels(ON, { member: true })).toEqual(["Home", "Events", board, ...tail]);
    // Account controls follow the whole Primary nav, so tab order stays nav then account.
    const html = renderHeader(ON, { header });
    expect(html.indexOf('href="/deals"')).toBeLessThan(html.indexOf('aria-label="Account"'));
    expect(html).not.toMatch(/tabindex="[1-9]/);
  });

  it("marks only the Game deals link current when it is the active page", () => {
    const { links } = primaryNav(renderHeader(ON, { header: { ...header, activeNav: "deals" } }));
    expect(links.filter((link) => link.current)).toEqual([
      { href: "/deals", text: "Game deals", current: "page" },
    ]);
  });

  it("leaves aria-current on the existing links when another page is active", () => {
    const events = primaryNav(
      renderHeader(ON, { header: { ...header, activeNav: "events" } }),
    ).links;
    expect(events.filter((link) => link.current)).toEqual([
      { href: "/events", text: "Events", current: "page" },
    ]);
    const event = primaryNav(renderHeader(ON, { header: { ...header, activeNav: "event" } })).links;
    expect(event.filter((link) => link.current)).toEqual([
      { href: "/events", text: "Events", current: "location" },
    ]);
  });

  it("renders exactly as before when the bit is off, absent or there is no layout", () => {
    const baseline = markup(renderHeader({}, { header, bare: true }));
    for (const html of [
      renderHeader(OFF, { header }),
      renderHeader(undefined as never, { header }),
    ]) {
      expect(markup(html)).toBe(baseline);
    }
    expect(baseline).not.toContain("/deals");
    expect(baseline).not.toContain("Game deals");
    for (const activeNav of ["home", "events", "event", "leaderboard"] as const) {
      const props = { header: { ...header, activeNav, member: true } };
      expect(markup(renderHeader(OFF, props))).toBe(
        markup(renderHeader({}, { ...props, bare: true })),
      );
      expect(renderHeader(OFF, props)).not.toContain("/deals");
    }
  });

  it("is the only difference between the flag-on and flag-off header", () => {
    const off = markup(renderHeader(OFF, { header }));
    const on = markup(renderHeader(ON, { header }));
    const spaced = (html: string) => html.replace(/\s+/g, " ");
    expect(spaced(on.replace('<a href="/deals">Game deals</a>', ""))).toBe(spaced(off));
  });
});

describe("error pages", () => {
  const nav = (data: unknown) => primaryNav(renderError(data as Record<string, unknown>));

  it("keep the header exactly as before while the bit is off", () => {
    for (const data of [OFF, undefined]) {
      const { links, markup } = nav(data);
      expect(links.map((link) => link.text)).toEqual(["Home", "Events"]);
      expect(markup).not.toContain("/deals");
    }
  });

  it("follow the same deploy-wide bit as the footer when it is on", () => {
    // ErrorShell renders through Shell, so it carries the same SiteHeader (and
    // SiteFooter) as every Kit page; the link appears wherever the footer's does.
    expect(nav(ON).links.map((link) => link.text)).toEqual(["Home", "Events", "Game deals"]);
    expect(renderError(ON)).toMatch(/<footer\b[\s\S]*href="\/deals"[\s\S]*<\/footer>/);
  });
});

describe("home page header", () => {
  // The home page draws its own header (not SiteHeader) but follows the same bit.
  const page = {
    nowMs: Date.UTC(2030, 6, 19, 12),
    session: null,
    sessionUnavailable: false,
    notice: null,
    joinResult: null,
    inviteUrl: "https://discord.gg/invite",
    appUrl: "https://example.test",
    counts: { memberCount: 42, onlineCount: 7, ranks: [] },
    countsSnapshot: {
      memberCount: 42,
      onlineCount: 7,
      observedAt: "2026-09-30T12:00:00.000Z",
      stale: false,
    },
    upcomingEvents: [],
    eventsUnavailable: false,
    featured: [],
    imageHosts: "",
    homeCopy: { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO },
  };
  const navs = (layout: unknown) =>
    [
      ...renderHome({ layout, page }).matchAll(
        /<nav\b[^>]*aria-label="Primary"[^>]*>[\s\S]*?<\/nav>/g,
      ),
    ].map(([nav = ""]) =>
      [...nav.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map(([, text = ""]) => text),
    );

  it("adds Game deals to both Primary navs (bar and menu) only when the bit is on", () => {
    expect(navs(ON)).toEqual([
      ["Events", "Game deals", "About"],
      ["Events", "Game deals", "About"],
    ]);
    for (const layout of [OFF, undefined]) {
      expect(navs(layout)).toEqual([
        ["Events", "About"],
        ["Events", "About"],
      ]);
      expect(renderHome({ layout, page })).not.toContain('href="/deals"');
    }
  });
});

describe("events document header", () => {
  // /events is rendered from an endpoint, outside the root layout, so the bit
  // has to be passed to the renderer explicitly.
  async function events(dealsLinked?: boolean) {
    const { db } = gameRecoveryFixture();
    const env = {
      APP_URL: GAME_ORIGIN,
      DISCORD_INVITE_URL: "https://discord.gg/example",
      ADMIN_DB: db,
      DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
    } as unknown as Env;
    const url = new URL("/events?view=list&month=2099-05", GAME_ORIGIN);
    const data = await loadEventsPage({
      env,
      url,
      method: "GET",
      island: false,
      request: new Request(url),
      setHeaders: () => {},
      deleteJoinCookie: () => {},
      dbForFn: async () => db,
      sessionForFn: async () => null,
      journeyForFn: async () => null,
      discordForFn: discordEventsSource,
    });
    return String((await renderKitEvents(data, {}, false, false, dealsLinked)).body);
  }

  it("shows Game deals in the Primary nav only when the endpoint passes the bit", async () => {
    const labels = (html: string) => primaryNav(html).links.map((link) => link.text);
    expect(labels(await events(true))).toEqual(["Home", "Events", "Game deals", "About"]);
    const off = await events(false);
    expect(labels(off)).toEqual(["Home", "Events", "About"]);
    expect(off).not.toContain('href="/deals"');
    expect(markup(await events())).toBe(markup(off));
    // EmberShell's footer reads the same bit, so the document footer follows it too.
    const footer = (html: string) => html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? "";
    expect(footer(await events(true))).toContain('href="/deals"');
    expect(footer(off)).not.toContain('href="/deals"');
  });
});
