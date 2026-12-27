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

const ON = { requestId: undefined, restoredWrite: false, dealsLinked: true };
const OFF = { requestId: undefined, restoredWrite: false };

let renderError: RenderPage;
let renderHome: RenderPage;
let cleanups: Array<() => void> = [];

beforeAll(async () => {
  const error = await createKitSsrRenderer("test/fixtures/kit-header-deals-error.svelte");
  const home = await createKitSsrRenderer("test/fixtures/kit-header-deals-home.svelte");
  renderError = error.renderPage;
  renderHome = home.renderPage;
  cleanups = [error.cleanup, home.cleanup];
});

afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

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

describe("error pages", () => {
  const nav = (data: unknown) => primaryNav(renderError(data as Record<string, unknown>));

  it("keep the header exactly as before while the bit is off", () => {
    for (const data of [OFF, undefined]) {
      const { links, markup } = nav(data);
      expect(links.map((link) => link.text)).toEqual(["Events", "About", "Join"]);
      expect(markup).not.toContain("/deals");
    }
  });

  it("follow the same deploy-wide bit as the footer when it is on", () => {
    expect(nav(ON).links.map((link) => link.text)).toEqual([
      "Events",
      "Game deals",
      "About",
      "Join",
    ]);
    expect(renderError(ON)).toMatch(/<footer\b[\s\S]*href="\/deals"[\s\S]*<\/footer>/);
  });
});

describe("home page header", () => {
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
  const labels = (layout: unknown) =>
    primaryNav(renderHome({ layout, page })).links.map((link) => link.text);

  it("adds Game deals to the Primary nav only when the bit is on", () => {
    expect(labels(ON)).toEqual(["Events", "Game deals", "About", "Join"]);
    for (const layout of [OFF, undefined]) {
      expect(labels(layout)).toEqual(["Events", "About", "Join"]);
      expect(renderHome({ layout, page })).not.toContain('href="/deals"');
    }
  });
});

describe("events document header", () => {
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
    expect(labels(await events(true))).toEqual(["Events", "Game deals", "About", "Join"]);
    const off = await events(false);
    expect(labels(off)).toEqual(["Events", "About", "Join"]);
    expect(off).not.toContain('href="/deals"');
    expect(markup(await events())).toBe(markup(off));
    const footer = (html: string) => html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? "";
    expect(footer(await events(true))).toContain('href="/deals"');
    expect(footer(off)).not.toContain('href="/deals"');
  });
});
