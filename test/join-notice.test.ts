import { readFileSync } from "node:fs";
import type { JSX } from "hono/jsx/jsx-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aboutPageData } from "../src/about-content";
import {
  ForbiddenPage,
  InternalErrorPage,
  MaintenancePage,
  NotFoundPage,
  RateLimitedPage,
  renderErrorDocument,
} from "../src/error-pages";
import type { Env, Session } from "../src/env";
import { EventPage } from "../src/events/pages";
import type { PublicEvent } from "../src/events/reads";
import { FAQS } from "../src/faq-content";
import { FALLBACK_RANKS, HOME_JOIN_RESULT_COPY, HOME_NOTICES, JOIN_INTRO } from "../src/home-copy";
import { JOIN_NOTICE } from "../src/join-notice";
import { RULES } from "../src/rules-content";
import { Recovery } from "../src/screens/recovery";
import app from "./app";
import { voiceViews } from "./fixtures/kit-voice-views";
import { auditJoinNotices, NOTICE_TEXT } from "./helpers/join-notice";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

const APP_URL = "https://next.example.test";
const INVITE = "https://discord.gg/invite";
const env = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: INVITE,
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
} as Env;

let renderPage: RenderPage;
let cleanup: (() => void) | undefined;
beforeAll(async () => {
  ({ renderPage, cleanup } = await createKitSsrRenderer("test/fixtures/kit-join-notice.svelte"));
}, 60000);
afterAll(() => cleanup?.());

const kit = (component: string, props: Record<string, unknown> = {}) =>
  auditJoinNotices(renderPage({ component, props }));

it("carries the approved wording and links", () => {
  expect(NOTICE_TEXT).toBe(
    "TWO is open only to adults aged 18 or older who live outside the EU/EEA and the UK. By joining or signing in, you agree to our Terms of Use and Privacy Policy.",
  );
  expect([JOIN_NOTICE.terms.href, JOIN_NOTICE.privacy.href]).toEqual(["/terms", "/privacy"]);
});

describe("Hono pages", () => {
  it.each([
    "/",
    "/?notice=signin_failed",
    "/?notice=join_failed",
    "/join",
    "/about",
    "/faq",
    "/rules",
    "/privacy",
    "/tools/crossplay-checker",
    "/no-such-page",
  ])("puts the notice before every join action on %s", async (path) => {
    const page = auditJoinNotices(await (await app.request(path, {}, env)).text());
    expect(page.actions.length).toBeGreaterThan(0);
    expect(page.unnoticed).toEqual([]);
  });

  it("puts the notice before every join action on error and recovery pages", async () => {
    const pages = [
      NotFoundPage({}),
      InternalErrorPage({ inviteUrl: INVITE }),
      RateLimitedPage({ inviteUrl: INVITE, adminBack: { href: "/admin", label: "Back" } }),
      ForbiddenPage({ inviteUrl: INVITE }),
      MaintenancePage({ inviteUrl: INVITE }),
      Recovery({
        title: "Sign-in failed",
        message: "Try again.",
        retryUrl: "/auth/discord",
        retryLabel: "Try again",
        inviteUrl: INVITE,
      }),
    ];
    for (const page of pages) {
      const audit = auditJoinNotices(await renderErrorDocument((await page) as JSX.Element));
      expect(audit.actions.length).toBeGreaterThan(1);
      expect(audit.unnoticed).toEqual([]);
    }
  });
});

describe("Hono event page", () => {
  const event = {
    id: 1n,
    eventKey: "01J00000000000000000000A01",
    title: "Night",
    status: "published",
    startsAt: new Date("2030-06-01T18:00:00Z"),
    endsAt: new Date("2030-06-01T20:00:00Z"),
    timezone: "UTC",
    location: null,
    description: null,
    capacity: null,
    goingCount: 0,
    goingOccupancy: 0,
    rsvpOpen: true,
  } as unknown as PublicEvent;
  const render = async (viewer: { session?: Session; member?: boolean }) =>
    auditJoinNotices(
      String(
        await EventPage({
          e: event,
          neighbors: { previous: null, next: null },
          related: [],
          appUrl: APP_URL,
          jsonLd: "{}",
          now: new Date("2030-05-31T12:00:00Z"),
          ...viewer,
        }),
      ),
    );

  it("puts the notice before every join action for guests", async () => {
    const page = await render({});
    expect(page.actions.length).toBeGreaterThan(3);
    expect(page.unnoticed).toEqual([]);
  });

  it("shows members no notice", async () => {
    const session = {
      id: "s",
      userId: "1",
      username: "Player",
      avatar: null,
      member: true,
      moderator: false,
    } as Session;
    expect((await render({ session, member: true })).notices).toBe(0);
  });
});

describe("Kit pages", () => {
  const home = (overrides: Record<string, unknown> = {}) => ({
    data: {
      nowMs: Date.UTC(2030, 6, 19, 12),
      session: null,
      sessionUnavailable: false,
      notice: null,
      joinResult: null,
      inviteUrl: INVITE,
      appUrl: APP_URL,
      counts: { memberCount: 42, onlineCount: 7, ranks: [] },
      countsSnapshot: null,
      upcomingEvents: [],
      eventsUnavailable: false,
      featured: [],
      imageHosts: "",
      homeCopy: { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO },
      ...overrides,
    },
  });
  const discordEvent = {
    source: "discord",
    discordId: "9",
    title: "Drop-in",
    startsAt: new Date("2030-07-19T20:00:00Z"),
    endsAt: null,
    timezone: "UTC",
    location: null,
  };
  const session = {
    userId: "1",
    username: "Player",
    avatar: null,
    member: false,
    moderator: false,
  };
  const member = { ...session, member: true };

  it.each([
    ["signed out", {}],
    ["with Discord events", { upcomingEvents: [discordEvent] }],
    ["signed in without membership", { session }],
    ["sign-in unavailable", { sessionUnavailable: true }],
    ["schedule unavailable", { eventsUnavailable: true }],
    ["sign-in failed", { notice: "signin_failed" }],
    ["join failed", { notice: "join_failed" }],
    ["already in the server", { session: member, joinResult: "already_member" }],
  ])("covers the homepage: %s", (_state, overrides) => {
    const page = kit("Home", home(overrides));
    expect(page.actions.length).toBeGreaterThan(0);
    if ((overrides as { session?: { member: boolean } }).session?.member)
      expect(page.unnoticed.every((action) => !/reinvite|Rejoin/.test(action))).toBe(true);
    else expect(page.unnoticed).toEqual([]);
  });

  it("shows signed-in members no notice on the homepage", () => {
    expect(kit("Home", home({ session: member })).notices).toBe(0);
  });

  const join = (overrides: Record<string, unknown> = {}) => ({
    data: {
      inviteUrl: INVITE,
      widgetUrl: null,
      widgetSnapshot: null,
      oneClickHref: "/join/discord?next=%2Fevents",
      appUrl: APP_URL,
      joinResult: null,
      notice: null,
      restoredWrite: false,
      joinCopy: { HOME_JOIN_RESULT_COPY, JOIN_INTRO },
      ...overrides,
    },
  });
  it.each([
    ["plain", {}],
    ["failed start", { notice: "start-failed" }],
    ["already in the server", { joinResult: "already_member" }],
    [
      "with the server widget",
      {
        widgetSnapshot: { name: "TWO", presenceCount: 2, inviteUrl: null, channels: [] },
      },
    ],
  ])("covers the join page: %s", (_state, overrides) => {
    const page = kit("Join", join(overrides));
    expect(page.actions.length).toBeGreaterThanOrEqual(3);
    expect(page.unnoticed).toEqual([]);
  });

  it.each([400, 403, 404, 410, 422, 429, 500, 503])("covers the %s error page", (code) => {
    const page = kit("ErrorShell", { code, inviteUrl: INVITE });
    expect(page.actions.length).toBeGreaterThan(0);
    expect(page.unnoticed).toEqual([]);
  });

  const leaf = { appUrl: APP_URL, leafCss: "" };
  const content: Array<[string, Record<string, unknown>]> = [
    ["About", { data: { ...aboutPageData(APP_URL), leafCss: "" } }],
    ["Faq", { data: { ...leaf, faqs: FAQS, lastReviewed: null } }],
    ["Rules", { data: { ...leaf, intro: "", rules: RULES, stamp: null } }],
    ["Privacy", { data: { ...leaf, html: "<p>Policy</p>", version: "16" } }],
    ["Crossplay", { data: { filters: {}, filterOptions: [], results: [], jsonLd: "{}" } }],
    ["EventMissing", { model: { suggestions: [] } }],
    ["HomeGuestIntro", {}],
    ["SelectedOffer", { name: "Game", slug: "game", offer: null }],
    ["MembersDirectoryHeader", { counts: { members: 1, attendedThisMonth: 1 }, guest: true }],
    ["LiveSentence", { ...voiceViews.guest }],
    [
      "Recovery",
      {
        title: "Sign-in failed",
        message: "",
        retryUrl: "/auth/discord",
        retryLabel: "Retry",
        inviteUrl: INVITE,
      },
    ],
    ["Shell", { title: "Page", theme: "home", children: () => {} }],
    ["EmberShell", { children: () => {} }],
  ];
  it.each(content)("covers %s", (component, props) => {
    const page = kit(component, props);
    expect(page.actions.length).toBeGreaterThan(0);
    expect(page.unnoticed).toEqual([]);
  });

  it("drops the notice from headers that offer no way to join", () => {
    for (const props of [{ authenticated: true }, { hideAccount: true }])
      expect(kit("EmberShell", { ...props, children: () => {} }).notices).toBe(0);
  });

  it("covers calendar cards and empty states for guests only", () => {
    const event = {
      kind: "event",
      key: "a",
      eventKey: "a",
      title: "Night",
      titleSegments: null,
      zone: "UTC",
      startsAt: new Date("2030-06-01T18:00:00Z"),
      endsAt: null,
      location: null,
      description: null,
      passage: null,
      availability: null,
      status: "published",
      game: null,
      host: "",
      goingCount: 1,
      goingOccupancy: 1,
      capacity: null,
    };
    for (const guest of [true, false]) {
      const shared = { member: !guest, inviteUrl: INVITE };
      const cards = [event, { ...event, kind: "discord" }].map((e) =>
        kit("CalendarCard", { ...shared, e, isPast: false, loginReturnTo: "/events" }),
      );
      const empties = ["never", "error", "partial"].map((kind) =>
        kit("CalendarEmpty", {
          ...shared,
          kind,
          state: { q: "", view: "list" },
          gameFilter: null,
          past: [],
        }),
      );
      for (const page of [...cards, ...empties]) {
        expect(page.notices).toBe(guest ? 1 : 0);
        if (guest) expect([page.actions.length, page.unnoticed]).toEqual([1, []]);
      }
    }
  });
});

it("gives Markdown readers the notice before the join link", async () => {
  const markdown = `${JOIN_NOTICE.lead}[Terms of Use](${APP_URL}/terms) and [Privacy Policy](${APP_URL}/privacy).`;
  for (const path of ["/about.md", "/faq.md", "/rules.md", "/privacy.md", "/join.md"]) {
    const body = await (await app.request(path, {}, env)).text();
    const link = body.search(/\]\([^)]*\/join(\/discord)?\)/);
    expect(body, path).toContain(markdown);
    expect(body.indexOf(markdown), path).toBeLessThan(link);
  }
});

it("keeps the wording that islands build in step with the shared notice", () => {
  for (const island of ["rsvp-button", "member-profile", "admin-event-editor"]) {
    const source = readFileSync(`public/islands/${island}.js`, "utf8");
    const parts = [
      JOIN_NOTICE.lead,
      JOIN_NOTICE.terms.label,
      JOIN_NOTICE.terms.href,
      JOIN_NOTICE.and,
      JOIN_NOTICE.privacy.label,
      JOIN_NOTICE.privacy.href,
    ];
    let from = 0;
    for (const part of parts) {
      const at = source.indexOf(part, from);
      expect(at, `${island}: ${part}`).toBeGreaterThanOrEqual(from);
      from = at + part.length;
    }
  }
});
