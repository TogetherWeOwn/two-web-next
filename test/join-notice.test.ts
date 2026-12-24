import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JSX } from "hono/jsx/jsx-runtime";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { publishedVersion } from "../ci/legal-page-version.mjs";
import { aboutPageData } from "../src/about-content";
import { renderTerms, TERMS_UPDATED } from "../src/ai-friendly/terms";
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
import honoApp from "../src/index";
import { POLICY_VERSION, renderPolicyPage } from "../src/privacy";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import { RULES } from "../src/rules-content";
import { Join } from "../src/screens/join";
import { Recovery } from "../src/screens/recovery";
import app from "./app";
import { voiceViews } from "./fixtures/kit-voice-views";
import { betweenNoticeAndButton, countNotices, NOTICE_TEXT, readPage } from "./helpers/join-notice";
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
  vi.stubGlobal("fetch", async () => {
    throw new Error("This test is offline");
  });
  ({ renderPage, cleanup } = await createKitSsrRenderer("test/fixtures/kit-join-notice.svelte"));
}, 60000);
afterAll(() => {
  vi.unstubAllGlobals();
  cleanup?.();
});

const kitHtml = (component: string, props: Record<string, unknown> = {}) =>
  renderPage({ component, props });
const kit = (component: string, props: Record<string, unknown> = {}) =>
  readPage(kitHtml(component, props));
const expectGuestPage = (page: ReturnType<typeof readPage>, label?: string) => {
  expect(page.notices, label).toBe(0);
  expect(page.invites, label).toEqual([]);
};

const widget = {
  name: "TWO",
  presenceCount: 2,
  inviteUrl: "https://discord.gg/widget",
  channels: [{ id: "1", name: "Lobby" }],
};
const joinStates: Array<[string, Record<string, unknown>]> = [
  ["no live member block", {}],
  ["live member block", { widgetSnapshot: widget }],
  ["live preview button", { widgetSnapshot: widget, widgetUrl: "https://discord.com/widget" }],
  ["preview button only", { widgetUrl: "https://discord.com/widget" }],
  ["already in the server", { joinResult: "already_member" }],
  ["just added", { joinResult: "added" }],
  ["failed start", { notice: "start-failed" }],
];

describe("/join shows the notice once, directly above Join with Discord", () => {
  it("carries the approved wording", () => {
    expect(NOTICE_TEXT).toBe("By continuing, you agree to our Terms of Use and Privacy Policy.");
  });

  const expectOneNotice = (html: string) => {
    const page = readPage(html);
    expect(page.notices).toBe(1);
    expect(page.text).toContain(NOTICE_TEXT);
    expect(html).toMatch(
      /data-join-notice[^>]*>(?:(?!<\/p>).)*href="\/terms"(?:(?!<\/p>).)*href="\/privacy"/s,
    );
    expect(betweenNoticeAndButton(html)).toBe("");
  };

  it.each(joinStates)("Kit: %s", (_state, overrides) => {
    expectOneNotice(
      kitHtml("Join", {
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
      }),
    );
  });

  it.each(joinStates)("Hono: %s", async (_state, overrides) => {
    const page = Join({ inviteUrl: INVITE, widgetUrl: null, appUrl: APP_URL, ...overrides });
    expectOneNotice(String(await page));
  });
});

describe("no other page shows the notice", () => {
  it("every Hono GET route without parameters", async () => {
    const paths = [
      ...new Set(
        honoApp.routes
          .filter(({ method, path }) => method === "GET" && !/[:*]/.test(path))
          .map(({ path }) => path),
      ),
    ];
    for (const known of ["/", "/events", "/join", "/about", "/faq", "/rules", "/privacy", "/terms"])
      expect(paths).toContain(known);
    for (const path of paths.filter((path) => path !== "/join")) {
      const response = await app.request(path, {}, env);
      const body = await response.text();
      const html = response.headers.get("content-type")?.startsWith("text/html");
      expect(html ? readPage(body).notices : countNotices(body), path).toBe(0);
    }
  }, 30_000);

  it.each([
    "/",
    "/?notice=signin_failed",
    "/?notice=join_failed",
    "/about",
    "/faq",
    "/rules",
    "/privacy",
    "/terms",
    "/tools/crossplay-checker",
    "/no-such-page",
  ])("sends guests on %s to /join, not straight into the server", async (path) => {
    expectGuestPage(readPage(await (await app.request(path, {}, env)).text()));
  });

  it.each([
    "/about.md",
    "/faq.md",
    "/rules.md",
    "/privacy.md",
    "/terms.md",
    "/join.md",
    "/tools/crossplay-checker.md",
    "/tools/timezone-planner.md",
    "/llms.txt",
  ])("%s", async (path) => {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(countNotices(body)).toBe(0);
    expect(body).not.toContain("/join/discord");
    if (path !== "/join.md") expect(body).not.toMatch(/\/discord\)|discord\.gg/);
  });

  it("error and recovery pages", async () => {
    const pages = [
      NotFoundPage({}),
      InternalErrorPage({}),
      RateLimitedPage({ adminBack: { href: "/admin", label: "Back" } }),
      ForbiddenPage({}),
      MaintenancePage({}),
      Recovery({
        title: "Sign-in failed",
        message: "Try again.",
        retryUrl: "/auth/discord",
        retryLabel: "Try again",
      }),
    ];
    for (const page of pages)
      expectGuestPage(readPage(await renderErrorDocument((await page) as JSX.Element)));
  });

  it("only the two join pages render the component and only one module holds the wording", () => {
    const files = ["src", "web/src", "assets", "public"].flatMap((root) =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(tsx?|svelte|js|html|md|css)$/.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name)),
    );
    const holding = (pattern: RegExp) =>
      files.filter((file) => pattern.test(readFileSync(file, "utf8"))).sort();
    expect(holding(/<JoinNotice\b/)).toEqual([
      "src/screens/join.tsx",
      "web/src/routes/join/+page.svelte",
    ]);
    expect(holding(/you agree to our /)).toEqual(["src/join-notice.ts"]);
    expect(holding(/data-join-notice/)).toEqual([
      "src/join-notice-view.tsx",
      "web/src/lib/JoinNotice.svelte",
    ]);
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
    readPage(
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

  it("sends guests to /join", async () => {
    expectGuestPage(await render({}));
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
  ])("homepage: %s", (_state, overrides) => {
    const page = kit("Home", home(overrides));
    expect(page.notices).toBe(0);
    if (!(overrides as { session?: { member: boolean } }).session?.member)
      expect(page.invites).toEqual([]);
    if ("joinResult" in overrides) expect(page.invites).toContain("/discord");
  });

  it("shows signed-in members no notice on the homepage", () => {
    expect(kit("Home", home({ session: member })).notices).toBe(0);
  });

  it.each([400, 403, 404, 410, 422, 429, 500, 503])("%s error page", (code) => {
    expectGuestPage(kit("ErrorShell", { code }));
  });

  const leaf = { appUrl: APP_URL, leafCss: "" };
  const content: Array<[string, Record<string, unknown>]> = [
    ["About", { data: { ...aboutPageData(APP_URL), leafCss: "" } }],
    ["Faq", { data: { ...leaf, faqs: FAQS, lastReviewed: null } }],
    ["Rules", { data: { ...leaf, intro: "", rules: RULES, stamp: null } }],
    [
      "Privacy",
      {
        data: {
          ...leaf,
          html: renderPolicyPage(POLICY_MARKDOWN, "privacy-heading"),
          version: POLICY_VERSION,
        },
      },
    ],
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
      },
    ],
    ["Shell", { title: "Page", theme: "home", children: () => {} }],
    ["EmberShell", { children: () => {} }],
  ];
  it.each(content)("%s", (component, props) => {
    expectGuestPage(kit(component, props));
  });

  it("schedule cards and empty states", () => {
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
      const cards = [event, { ...event, kind: "discord" }].map((e) =>
        kit("CalendarCard", {
          e,
          isPast: false,
          member: !guest,
          inviteUrl: INVITE,
          loginReturnTo: "/events",
        }),
      );
      const schedule = (state: Record<string, unknown>) =>
        kit("CalendarScreen", {
          state: { view: "list", month: "2030-06", q: "", past: false, page: 1 },
          appUrl: APP_URL,
          games: [],
          gameFilter: null,
          past: [],
          gapPast: [],
          upcoming: [],
          totalPages: 0,
          emptyState: null,
          discordFailed: false,
          searchMiss: false,
          inviteUrl: INVITE,
          member: !guest,
          weeks: [],
          zone: "UTC",
          now: new Date("2030-06-01T12:00:00Z"),
          ...state,
        });
      const askingToJoin = [
        schedule({ emptyState: "never" }),
        schedule({ emptyState: "error" }),
        schedule({ discordFailed: true, hasVisibleResults: true }),
      ];
      const rest = [schedule({ emptyState: "gap" }), schedule({ searchMiss: true })];
      for (const page of [...cards, ...askingToJoin, ...rest]) {
        expect(page.notices).toBe(0);
        if (guest) expect(page.invites).toEqual([]);
      }
      if (!guest) for (const page of askingToJoin) expect(page.invites).toEqual([INVITE]);
    }
  });
});

describe("policy pages show the text and the date, nothing about versions", () => {
  const terms = async (path: string) => (await app.request(path, {}, env)).text();
  const expectPolicyPage = (visible: string, title: string) => {
    expect(visible).toContain(`${title} Last updated: December 23, 2026 `);
    expect(visible).not.toMatch(
      /\bversions?\b|\beffective\b|what changes|github\.com|privacy-policy-v/i,
    );
  };

  it("/privacy in both renderers", async () => {
    const kitPage = kitHtml("Privacy", {
      data: {
        appUrl: APP_URL,
        html: renderPolicyPage(POLICY_MARKDOWN, "privacy-heading"),
        version: POLICY_VERSION,
      },
    });
    for (const html of [kitPage, await terms("/privacy")]) {
      expectPolicyPage(readPage(html).text, "Privacy Policy");
      expect(html).not.toMatch(/href="https:\/\/github\.com/);
      expect(publishedVersion("/privacy", html)).toBe(POLICY_VERSION);
      expect(readPage(html.slice(html.indexOf('data-testid="privacy-policy"'))).text).not.toContain(
        "Join with Discord",
      );
    }
  });

  it("/terms, live and staged", async () => {
    const html = await terms("/terms");
    expectPolicyPage(readPage(html).text, "Terms of Use");
    expect(publishedVersion("/terms", html)).toBe(3);
    const staged = renderTerms(readFileSync("content/terms-of-use-v2.md", "utf8"), TERMS_UPDATED);
    expectPolicyPage(readPage(staged.html).text, "Terms of Use");
    expect(staged.version).toBe("2");
  });

  it.each([
    ["/privacy.md", "Privacy Policy", POLICY_VERSION],
    ["/terms.md", "Terms of Use", 3],
  ] as const)("%s", async (path, title, version) => {
    const markdown = await terms(path);
    expect(publishedVersion(path, markdown)).toBe(version);
    const [before, comment, ...more] = markdown.split("<!--");
    expect(more).toEqual([]);
    const [marker, after] = comment!.split("-->");
    expect(marker).toMatch(/^ two-(policy|terms)-version: \d+ $/);
    const visible = `${before}${after}`.replace(/\s+/g, " ");
    expectPolicyPage(visible, `# ${title}`);
    expect(visible).not.toContain("Join with Discord");
  });
});
