import { serializeSigned } from "hono/utils/cookie";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { events } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import { priorGrid } from "../src/hotzones/aggregates";
import { dealsMarkdown } from "../src/games/deals-hub";
import type { observeHttpRequest } from "../src/http/request-observation";
import { loadEventsPage } from "../src/kit-events";
import { renderEventsHtml } from "../src/kit-events-html";
import { loadMembersBoardData } from "../src/kit-members";
import { resolveKitProfile } from "../src/profiles/kit";
import type { MemberView } from "../src/profiles/store";
import { PLANNER_PATH, PLANNER_VARY } from "../src/timezone-planner";
import { renderPlannerWithEdgeCache } from "../src/timezone-planner-edge";
import { dispatchHookRequest } from "../src/route-ownership";
import type { PublicEvent } from "../src/events/reads";
import { gdaGameId, gdaRankCredit, gdaRankResponse } from "./fixtures/gda-rank";
import { catalogPayloads, mixedPlatforms } from "./fixtures/catalog";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import type { createKitSsrRenderer } from "./helpers/kit-ssr-render";

vi.mock("postgres", () => ({
  default: vi.fn(() => {
    throw new Error("database unavailable");
  }),
}));

const PROBE_SNOWFLAKE = "987654321098765432";
const PROBE_SNOWFLAKE_2 = "876543210987654321";
const PROBE_SNOWFLAKE_3 = "765432109876543210";

const PROBE_USERNAME = "leak-probe-\u202Erebmem-zz9\u202C\u200F";
const PROBE_USERNAME_2 = "leak-probe-\u0301\uD83D\uDC80\u6F22\u5B57-qq4";
const PROBE_EMAIL = "leak-probe-member-zz9@example.test";

const MEMBER_NEEDLES = [
  PROBE_SNOWFLAKE,
  PROBE_SNOWFLAKE_2,
  PROBE_SNOWFLAKE_3,
  PROBE_USERNAME,
  PROBE_USERNAME_2,
  PROBE_EMAIL,
];

const SESSION_BEARER_RE = /two_[A-Za-z0-9_-]{43}/;
const PROBE_SESSION = `two_${"z".repeat(43)}`;

function serializePayload(data: unknown): string {
  return JSON.stringify(data, (_key, value: unknown) =>
    typeof value === "bigint" ? `bigint:${value.toString()}` : value,
  );
}

function findMemberBytes(bytes: string, extraKeys: string[] = []): string[] {
  const found = MEMBER_NEEDLES.filter((needle) => bytes.includes(needle));
  if (SESSION_BEARER_RE.test(bytes)) found.push("session-bearer-shape");
  for (const key of extraKeys) {
    if (bytes.includes(key)) found.push(key);
  }
  return found;
}

function assertNoMemberBytes(bytes: string, route: string, extraKeys: string[] = []): void {
  for (const needle of MEMBER_NEEDLES) {
    expect(bytes, `${route} payload leaked ${needle}`).not.toContain(needle);
  }
  expect(bytes, `${route} payload leaked a session bearer`).not.toMatch(SESSION_BEARER_RE);
  for (const key of extraKeys) {
    expect(bytes, `${route} payload leaked ${key}`).not.toContain(key);
  }
}

const PUBLIC_DISCORD_EVENT_ID = "111222333444555667";
const GUILD_ID = "326474832151838730";

const EVENT_STARTS_AT = new Date("2026-11-05T18:00:00.000Z");
const EVENT_ENDS_AT = new Date("2026-11-05T21:00:00.000Z");
const PAST_STARTS_AT = new Date("2026-08-05T18:00:00.000Z");
const PAST_ENDS_AT = new Date("2026-08-05T21:00:00.000Z");

function hostileEventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 7,
    eventKey: "hostile-event-key-zz9",
    title: "Hostile Teaser Title zz9 \u6F22\u5B57",
    game: "Hostile Game qq4",
    description: "Hostile description \u2026 \uD83D\uDC80 with maximal fields",
    accessibilityNotes: "Hostile access notes",
    startsAt: EVENT_STARTS_AT,
    endsAt: EVENT_ENDS_AT,
    timezone: "Europe/London",
    location: "Hostile Hall qq4",
    organizer_name: "Hostile Organizer Display",
    join_url: "https://example.test/join/hostile",
    join_instructions: "Hostile instructions",
    capacity: 25,
    status: "published",
    discordEventId: PUBLIC_DISCORD_EVENT_ID,
    syncRevision: 3,
    syncedRevision: 2,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: PROBE_SNOWFLAKE,
    rsvpOpen: true,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: new Date("2026-09-01T10:00:00.000Z"),
    updatedAt: new Date("2026-09-02T10:00:00.000Z"),
    icsSequence: "0",
    ...overrides,
  };
}

function hostileUsers(): { id: string; username: string }[] {
  return [
    { id: PROBE_SNOWFLAKE, username: PROBE_USERNAME },
    { id: PROBE_SNOWFLAKE_2, username: PROBE_EMAIL },
  ];
}

function hostileRsvps(eventId: number): { eventId: number; userId: string; status: string }[] {
  return [
    { eventId, userId: PROBE_SNOWFLAKE, status: "going" },
    { eventId, userId: PROBE_SNOWFLAKE_2, status: "going" },
    { eventId, userId: "100000000000000001", status: "going" },
  ];
}

function hostileFeatured(): unknown[][] {
  return [[11, "Hostile Featured zz9", "Hostile featured body", null, null, null, null, null]];
}

function hostileAttempts(): { discordId: string; outcome: string; createdAt: Date }[] {
  return [
    { discordId: PROBE_SNOWFLAKE, outcome: "added", createdAt: new Date("2026-01-05T18:10:00Z") },
    {
      discordId: PROBE_SNOWFLAKE_2,
      outcome: "already_member",
      createdAt: new Date("2026-01-05T18:40:00Z"),
    },
    { discordId: PROBE_SNOWFLAKE, outcome: "added", createdAt: new Date("2026-01-06T09:00:00Z") },
    { discordId: PROBE_SNOWFLAKE_2, outcome: "error", createdAt: new Date("2026-01-06T10:00:00Z") },
    { discordId: PROBE_SNOWFLAKE_3, outcome: "added", createdAt: new Date("2026-01-06T11:00:00Z") },
  ];
}

function hostileProfiles(): { userId: string; leaderboardOptOut: boolean | null }[] {
  return [
    { userId: PROBE_SNOWFLAKE, leaderboardOptOut: false },
    { userId: PROBE_SNOWFLAKE_3, leaderboardOptOut: true },
  ];
}

function hostileTransient(): {
  discordId: string;
  status: "scheduled";
  title: string;
  description: string | null;
  location: string | null;
  startsAt: Date;
  endsAt: Date | null;
} {
  return {
    discordId: "222333444555666778",
    status: "scheduled",
    title: "Hostile Discord Transient qq4",
    description: null,
    location: "Discord Stage",
    startsAt: new Date(Date.now() + 7200_000),
    endsAt: null,
  };
}

function hostileWidgetJson(): Record<string, unknown> {
  return {
    id: GUILD_ID,
    name: "Together We Own",
    instant_invite: "https://discord.gg/widget-invite",
    presence_count: 42,
    channels: [{ id: "1", name: "stage-night", position: 1 }],
    members: [
      { username: PROBE_USERNAME, status: "dnd" },
      { username: PROBE_EMAIL, status: "idle" },
      { username: PROBE_USERNAME_2, status: "online" },
    ],
  };
}

type FakeStored = {
  eventRows: Record<string, unknown>[];
  users: { id: string; username: string }[];
  rsvps: { eventId: number; userId: string; status: string }[];
  featured: unknown[][];
  attempts: { discordId: string; outcome: string; createdAt: Date }[];
  profiles: { userId: string; leaderboardOptOut: boolean | null }[];
  eventsCount: number;
};

function storedFixture(overrides: Partial<FakeStored> = {}): FakeStored {
  return {
    eventRows: [],
    users: [],
    rsvps: [],
    featured: [],
    attempts: [],
    profiles: [],
    eventsCount: 0,
    ...overrides,
  };
}

function fakeDb(stored: FakeStored): Db {
  const eventColumns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
  const toRow = (row: Record<string, unknown>): unknown[] =>
    eventColumns.map((key) => {
      const value = row[key as string];
      return value instanceof Date ? value.toISOString() : (value ?? null);
    });
  const db = drizzle(async (sql: string) => {
    if (sql.includes("set_config")) return { rows: [] };
    if (sql.includes('from "featured_contents"')) {
      const selectList = sql.slice(0, sql.indexOf('from "featured_contents"'));
      const isBaseRead = selectList.includes('"starts_at"');
      return { rows: isBaseRead ? stored.featured : stored.featured.map((row) => row.slice(0, 6)) };
    }
    if (sql.includes('from "rsvps"')) {
      const namedOnly = sql.includes('"users"');
      const byEvent = new Map<number, number>();
      for (const rsvp of stored.rsvps) {
        if (rsvp.status !== "going") continue;
        if (namedOnly) {
          const user = stored.users.find((u) => u.id === rsvp.userId);
          if (!user || user.username === "") continue;
        }
        byEvent.set(rsvp.eventId, (byEvent.get(rsvp.eventId) ?? 0) + 1);
      }
      return { rows: [...byEvent.entries()].map(([eventId, n]) => [eventId, n]) };
    }
    if (sql.includes('from "join_attempts"')) {
      const buckets = new Map<string, number>();
      for (const attempt of stored.attempts) {
        if (attempt.outcome !== "added" && attempt.outcome !== "already_member") continue;
        const profile = stored.profiles.find((p) => p.userId === attempt.discordId);
        if (profile && profile.leaderboardOptOut === true) continue;
        const key = `${attempt.createdAt.getUTCDay()}:${attempt.createdAt.getUTCHours()}`;
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
      }
      return {
        rows: [...buckets.entries()].map(([key, n]) => {
          const [dow, hr] = key.split(":").map(Number);
          return [dow, hr, n];
        }),
      };
    }
    if (sql.includes('from "events"')) {
      if (sql.includes("count(")) return { rows: [[stored.eventsCount]] };
      if (sql.includes('"timezone"') && !sql.includes('"title"')) return { rows: [] };
      if (sql.includes("discord_event_id") && !sql.includes('"title"')) return { rows: [] };
      return { rows: stored.eventRows.map(toRow) };
    }
    return { rows: [] };
  }) as unknown as Db;
  Object.assign(db, { transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(db) });
  return db;
}

const ENV_KEY = "__kitNoMemberDataContractEnv";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type LoadCookies = { delete: (name: string, options: Record<string, unknown>) => void };
type AnyLoadArgs = {
  url?: URL;
  request?: Request;
  locals?: Record<string, unknown>;
  params?: Record<string, string>;
  cookies?: LoadCookies;
  setHeaders?: (headers: Record<string, string>) => void;
};
type AnyLoad = (args: AnyLoadArgs) => Promise<Record<string, unknown>>;

type BundleLoads = {
  homeLoad: AnyLoad;
  pastLoad: AnyLoad;
  joinLoad: AnyLoad;
  gameLoad: AnyLoad;
  gameShare: (args: { request: Request; params: { slug: string } }) => Promise<Response>;
  kitLogRoute: typeof import("../src/http/request-observation").kitLogRoute;
  gameMarkdown: (args: { request: Request; params: { slug: string } }) => Promise<Response>;
  gameMarkdownHead: BundleLoads["gameMarkdown"];
  gamesLoad: AnyLoad;
  dealsLoad: AnyLoad;
  dealsMarkdown: (args: Pick<AnyLoadArgs, "request" | "locals">) => Promise<Response>;
  dealsFilter: (args: Pick<AnyLoadArgs, "request" | "url" | "locals">) => Promise<Response>;
  observeHttpRequest: typeof observeHttpRequest;
  dispatchHookRequest: typeof import("../src/route-ownership").dispatchHookRequest;
  aboutLoad: AnyLoad;
  faqLoad: AnyLoad;
  rulesLoad: AnyLoad;
  privacyLoad: AnyLoad;
  crossplayLoad: AnyLoad;
  gamePickerLoad: AnyLoad;
  plannerLoad: AnyLoad;
  hotzonesLoad: AnyLoad;
  signalLoad: AnyLoad;
  resetHomeGuestCache: () => void;
};

type SharedStub = {
  env: Record<string, unknown>;
  pending: Promise<unknown>[];
  waitUntil: (work: Promise<unknown>) => void;
  kitError: (status: number, body: string | { message: string }) => never;
  kitRedirect: (status: number, location: string) => never;
  kitRead: (file: string) => Response;
};

let loads: BundleLoads;
let scratch = "";

function shared(): SharedStub {
  return (globalThis as Record<string, unknown>)[ENV_KEY] as SharedStub;
}

function useEnv(next: Record<string, unknown>): void {
  const env = shared().env;
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, next);
}

function baseEnv(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    APP_URL: "https://next.example.test",
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_INVITE_URL: "https://discord.gg/invite",
    DISCORD_CLIENT_SECRET: "test-discord-client-secret",
    DISCORD_BOT_TOKEN: "test-discord-bot-token",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    RULES_LAST_UPDATED: "2026-01-01",
    FEATURED_IMAGE_HOSTS: "example.test",
    ...extra,
  };
}

beforeAll(async () => {
  const pending: Promise<unknown>[] = [];
  (globalThis as Record<string, unknown>)[ENV_KEY] = {
    env: {},
    pending,
    waitUntil: (work: Promise<unknown>) => {
      pending.push(work);
    },
    kitError: (status: number, input: string | { message: string }): never => {
      const body = typeof input === "string" ? { message: input } : input;
      throw Object.assign(new Error(body.message), { status, body });
    },
    kitRedirect: (status: number, location: string): never => {
      throw Object.assign(new Error("redirect"), { status, location });
    },
    kitRead: (file: string) => new Response(new Uint8Array(readFileSync(file))),
  } satisfies SharedStub;
  const route = (rel: string): string => join(root, rel);
  scratch = mkdtempSync(join(tmpdir(), "kit-no-member-data-contract-"));
  const outfile = join(scratch, "kit-public-loads-bundle.mjs");
  await build({
    stdin: {
      contents: [
        `import { env } from "cloudflare:workers";`,
        `import { load as routeLoad } from ${JSON.stringify(route("web/src/routes/+page.server.ts"))};`,
        `import { prepareKitHomePanels } from ${JSON.stringify(join(root, "src/kit-home-panels.ts"))};`,
        `export const homeLoad = async (args) => routeLoad({ ...args, locals: { ...args.locals, homePanels: await prepareKitHomePanels(env, args.request) } });`,
        `export { load as pastLoad } from ${JSON.stringify(route("web/src/routes/events/past/+page.server.ts"))};`,
        `export { load as joinLoad } from ${JSON.stringify(route("web/src/routes/join/+page.server.ts"))};`,
        `export { load as gameLoad } from ${JSON.stringify(route("web/src/routes/games/[slug]/+page.server.ts"))};`,
        `export { GET as gameShare } from ${JSON.stringify(route("web/src/routes/games/[slug]/share.png/+server.ts"))};`,
        `export { GET as gameMarkdown, HEAD as gameMarkdownHead } from ${JSON.stringify(route("web/src/routes/games/[slug].md/+server.ts"))};`,
        `export { load as gamesLoad } from ${JSON.stringify(route("web/src/routes/games/+page.server.ts"))};`,
        `export { load as dealsLoad } from ${JSON.stringify(route("web/src/routes/deals/+page.server.ts"))};`,
        `export { GET as dealsMarkdown } from ${JSON.stringify(route("web/src/routes/deals.md/+server.ts"))};`,
        `export { GET as dealsFilter } from ${JSON.stringify(route("web/src/routes/deals/filter/+server.ts"))};`,
        `export { observeHttpRequest, kitLogRoute } from ${JSON.stringify(route("src/http/request-observation.ts"))};`,
        `export { dispatchHookRequest } from ${JSON.stringify(route("src/route-ownership.ts"))};`,
        `export { load as aboutLoad } from ${JSON.stringify(route("web/src/routes/about/+page.server.ts"))};`,
        `export { load as faqLoad } from ${JSON.stringify(route("web/src/routes/faq/+page.server.ts"))};`,
        `export { load as rulesLoad } from ${JSON.stringify(route("web/src/routes/rules/+page.server.ts"))};`,
        `export { load as privacyLoad } from ${JSON.stringify(route("web/src/routes/privacy/+page.server.ts"))};`,
        `export { load as crossplayLoad } from ${JSON.stringify(route("web/src/routes/tools/crossplay-checker/+page.server.ts"))};`,
        `export { load as gamePickerLoad } from ${JSON.stringify(route("web/src/routes/tools/game-picker/+page.server.ts"))};`,
        `export { load as plannerLoad } from ${JSON.stringify(route("web/src/routes/tools/timezone-planner/+page.server.ts"))};`,
        `export { load as hotzonesLoad } from ${JSON.stringify(route("web/src/routes/hotzones/+page.server.ts"))};`,
        `export { load as signalLoad } from ${JSON.stringify(route("web/src/routes/hotzones/[signal]/+page.server.ts"))};`,
        `export { __resetHomeGuestCacheForTests as resetHomeGuestCache } from ${JSON.stringify(route("src/home-cache.ts"))};`,
        ``,
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "warning",
    absWorkingDir: root,
    nodePaths: [join(root, "node_modules")],
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "kit-no-member-data-contract-env",
        setup(plugin) {
          plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "kit-no-member-data-contract-env",
            namespace: "kit-no-member-data-contract",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "kit-no-member-data-contract" }, () => ({
            contents: [
              `export const env = globalThis[${JSON.stringify(ENV_KEY)}].env;`,
              `export const waitUntil = globalThis[${JSON.stringify(ENV_KEY)}].waitUntil;`,
              ``,
            ].join("\n"),
            loader: "js",
          }));
          plugin.onResolve({ filter: /^(?:@sveltejs\/kit|\$app\/server)$/ }, () => ({
            path: "kit-no-member-data-contract-kit",
            namespace: "kit-no-member-data-contract-kit",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "kit-no-member-data-contract-kit" }, () => ({
            contents: [
              `export const error = globalThis[${JSON.stringify(ENV_KEY)}].kitError;`,
              `export const redirect = globalThis[${JSON.stringify(ENV_KEY)}].kitRedirect;`,
              `export const read = globalThis[${JSON.stringify(ENV_KEY)}].kitRead;`,
              ``,
            ].join("\n"),
            loader: "js",
          }));
          plugin.onResolve({ filter: /\/mona-sans-semibold\.ttf\?url&no-inline$/ }, () => ({
            path: route("web/src/lib/server/mona-sans-semibold.ttf"),
            namespace: "kit-no-member-data-contract-font",
          }));
          plugin.onLoad(
            { filter: /.*/, namespace: "kit-no-member-data-contract-font" },
            ({ path }) => ({
              contents: path,
              loader: "text",
            }),
          );
        },
      },
    ],
  });
  loads = (await import(pathToFileURL(outfile).href)) as unknown as BundleLoads;
}, 120000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[ENV_KEY];
});

afterEach(async () => {
  await Promise.all(shared().pending.splice(0));
  loads.resetHomeGuestCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function guestArgs(url: string): AnyLoadArgs {
  return {
    url: new URL(url),
    request: new Request(url, { method: "GET" }),
    locals: { status: "guest" },
    cookies: { delete: () => {} },
    setHeaders: () => {},
  };
}

describe("no-member-data detector", () => {
  it("flags every planted needle and the bearer shape, and passes a clean payload", () => {
    const hostile = {
      createdBy: PROBE_SNOWFLAKE,
      ids: [PROBE_SNOWFLAKE_2, PROBE_SNOWFLAKE_3],
      names: [PROBE_USERNAME, PROBE_USERNAME_2, PROBE_EMAIL],
      bearer: PROBE_SESSION,
    };
    const found = findMemberBytes(serializePayload(hostile), ['"createdBy"']);
    expect(found).toContain(PROBE_SNOWFLAKE);
    expect(found).toContain(PROBE_SNOWFLAKE_2);
    expect(found).toContain(PROBE_SNOWFLAKE_3);
    expect(found).toContain(PROBE_USERNAME);
    expect(found).toContain(PROBE_USERNAME_2);
    expect(found).toContain(PROBE_EMAIL);
    expect(found).toContain("session-bearer-shape");
    expect(found).toContain('"createdBy"');
    expect(findMemberBytes(serializePayload({ title: "clean", n: 1 }))).toEqual([]);
    expect(findMemberBytes("__Host-two_session cookie-name prose")).toEqual([]);
  });

  it("fixtures actually carry the hostile needles", () => {
    const bytes = serializePayload({
      event: hostileEventRow(),
      users: hostileUsers(),
      rsvps: hostileRsvps(7),
      attempts: hostileAttempts(),
      widget: hostileWidgetJson(),
    });
    for (const needle of MEMBER_NEEDLES) {
      expect(bytes, `fixture dropped ${needle}`).toContain(needle);
    }
  });
});

describe("Kit GET / anonymous payload", () => {
  it("serves hostile rows with aggregates only: no createdBy, usernames or bearers", async () => {
    const eventId = 7;
    useEnv(
      baseEnv({
        ADMIN_DB: fakeDb(
          storedFixture({
            eventRows: [hostileEventRow({ id: eventId })],
            users: hostileUsers(),
            rsvps: hostileRsvps(eventId),
            featured: hostileFeatured(),
          }),
        ),
        DISCORD_EVENTS: { upcoming: async () => [hostileTransient()], lastReadFailed: () => false },
      }),
    );
    const data = await loads.homeLoad(guestArgs("https://example.test/"));

    const upcoming = data["upcomingEvents"] as Array<Record<string, unknown>>;
    const titles = upcoming.map((row) => row["title"]);
    expect(titles).toContain("Hostile Teaser Title zz9 \u6F22\u5B57");
    expect(titles).toContain("Hostile Discord Transient qq4");
    const canonical = upcoming.find((row) => row["source"] === "canonical") as Record<
      string,
      unknown
    >;
    expect(canonical["goingCount"]).toBe(2);
    expect(canonical["goingOccupancy"]).toBe(3);
    const featured = data["featured"] as Array<Record<string, unknown>>;
    expect(featured.map((row) => row["title"])).toContain("Hostile Featured zz9");
    expect(data["session"]).toBeNull();

    assertNoMemberBytes(serializePayload(data), "GET /", ['"createdBy"']);
  });
});

describe("Kit GET /events/past anonymous payload", () => {
  it("serves hostile archive rows with no authorship snowflakes or member bytes", async () => {
    const eventId = 7;
    useEnv(
      baseEnv({
        ADMIN_DB: fakeDb(
          storedFixture({
            eventRows: [
              hostileEventRow({
                id: eventId,
                status: "past",
                startsAt: PAST_STARTS_AT,
                endsAt: PAST_ENDS_AT,
              }),
            ],
            users: hostileUsers(),
            rsvps: hostileRsvps(eventId),
            eventsCount: 1,
          }),
        ),
      }),
    );
    const data = await loads.pastLoad(guestArgs("https://example.test/events/past"));

    const rows = data["rows"] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["title"]).toBe("Hostile Teaser Title zz9 \u6F22\u5B57");
    expect(rows[0]?.["goingCount"]).toBe(2);
    expect(rows[0]?.["goingOccupancy"]).toBe(3);

    assertNoMemberBytes(serializePayload(data), "GET /events/past", ['"createdBy"']);
  });

  describe("search-only payload fields", () => {
    const BASE_ROW_KEYS = [
      "eventKey",
      "title",
      "startsAt",
      "timezone",
      "location",
      "game",
      "organizer_name",
      "goingCount",
      "goingOccupancy",
      "capacity",
      "discordEventId",
    ].sort();
    const TEASER_TITLE = "Hostile Teaser Title zz9 漢字";
    const TEASER_DESCRIPTION =
      "The teaser reel returns. Hostile description … 💀 with maximal fields";
    const EMOJI = "😀";
    const LONG_DESCRIPTION = `${EMOJI.repeat(200)} needle ${EMOJI.repeat(300)}`;

    type ArchiveRow = Record<string, unknown>;

    function archiveRow(id: number, overrides: Record<string, unknown>): Record<string, unknown> {
      return hostileEventRow({
        id,
        status: "past",
        startsAt: PAST_STARTS_AT,
        endsAt: PAST_ENDS_AT,
        ...overrides,
      });
    }

    const descriptionRow = (): Record<string, unknown> =>
      archiveRow(7, { description: TEASER_DESCRIPTION });
    const noDescriptionRow = (): Record<string, unknown> =>
      archiveRow(8, {
        eventKey: "no-description-b",
        title: "Teaser Night Two",
        description: null,
        createdBy: PROBE_SNOWFLAKE_2,
      });
    const emptyDescriptionRow = (): Record<string, unknown> =>
      archiveRow(9, {
        eventKey: "empty-description-c",
        title: "Teaser Night Three",
        description: "",
        createdBy: PROBE_SNOWFLAKE_3,
      });
    const longDescriptionRow = (): Record<string, unknown> =>
      archiveRow(10, {
        eventKey: "long-description-d",
        title: "Archive Needle Night",
        description: LONG_DESCRIPTION,
      });

    async function servedArchive(
      eventRows: Record<string, unknown>[],
      search: string,
    ): Promise<{
      payload: { rows: ArchiveRow[]; q: string };
      bytes: string;
      headers: Record<string, string>;
    }> {
      useEnv(
        baseEnv({
          ADMIN_DB: fakeDb(
            storedFixture({
              eventRows,
              users: hostileUsers(),
              rsvps: hostileRsvps(7),
              eventsCount: eventRows.length,
            }),
          ),
        }),
      );
      const headers: Record<string, string> = {};
      const args = guestArgs(`https://example.test/events/past${search}`);
      args.setHeaders = (set) => Object.assign(headers, set);
      const data = await loads.pastLoad(args);
      const bytes = serializePayload(data);
      return { payload: JSON.parse(bytes) as { rows: ArchiveRow[]; q: string }, bytes, headers };
    }

    function rowByKey(rows: ArchiveRow[], eventKey: string): ArchiveRow {
      const row = rows.find((candidate) => candidate["eventKey"] === eventKey);
      expect(row, `serialized rows lack ${eventKey}`).toBeDefined();
      return row as ArchiveRow;
    }

    const sortedKeys = (row: ArchiveRow): string[] => Object.keys(row).sort();
    const joined = (segments: unknown): string =>
      (segments as { text: string }[]).map((segment) => segment.text).join("");

    const BLANK_QUERIES: [string, string][] = [
      ["a missing q", ""],
      ["an empty q", "?q="],
      ["a spaces-only q", "?q=%20%20%20"],
      ["a tab/space/NUL-only q", "?q=%09%20%00%20"],
    ];

    for (const [label, search] of BLANK_QUERIES) {
      it(`ships only the eleven base keys per row for ${label}, descriptions and all`, async () => {
        const { payload, bytes, headers } = await servedArchive(
          [descriptionRow(), noDescriptionRow(), emptyDescriptionRow(), longDescriptionRow()],
          search,
        );

        expect(payload.q).toBe("");
        expect(payload.rows).toHaveLength(4);
        const first = rowByKey(payload.rows, "hostile-event-key-zz9");
        expect(first["title"]).toBe(TEASER_TITLE);
        expect(first["organizer_name"]).toBe("Hostile Organizer Display");
        expect(first["goingCount"]).toBe(2);
        expect(first["goingOccupancy"]).toBe(3);
        expect(first["capacity"]).toBe(25);
        for (const row of payload.rows) {
          expect(sortedKeys(row), `row ${String(row["eventKey"])} keys`).toEqual(BASE_ROW_KEYS);
        }
        for (const key of ['"passage"', '"titleSpans"', '"description"']) {
          expect(bytes, `blank-query payload carried ${key}`).not.toContain(key);
        }
        expect(bytes).not.toContain("with maximal fields");
        expect(bytes).not.toContain(LONG_DESCRIPTION.slice(0, 40));
        assertNoMemberBytes(bytes, "GET /events/past (blank q)", ['"createdBy"']);
        expect(headers["cache-control"]).toBe("public, max-age=300");
        expect(headers["x-two-past-cacheable"]).toBe("true");
        expect(headers["vary"]).toBe("Cookie");
      });
    }

    it("adds titleSpans to every row and passage only to rows with a description for a normalized q", async () => {
      const { payload, bytes, headers } = await servedArchive(
        [descriptionRow(), noDescriptionRow(), emptyDescriptionRow()],
        "?q=%20%20teaser%09%00",
      );

      expect(payload.q).toBe("teaser");
      expect(payload.rows).toHaveLength(3);

      const withDescription = rowByKey(payload.rows, "hostile-event-key-zz9");
      expect(sortedKeys(withDescription)).toEqual(
        [...BASE_ROW_KEYS, "passage", "titleSpans"].sort(),
      );
      expect(withDescription["titleSpans"]).toEqual([
        { text: "Hostile ", match: false },
        { text: "Teaser", match: true },
        { text: " Title zz9 漢字", match: false },
      ]);
      expect(withDescription["passage"]).toEqual([
        { text: "The ", match: false },
        { text: "teaser", match: true },
        { text: " reel returns. Hostile description … 💀 with maximal fields", match: false },
      ]);
      expect(withDescription["title"]).toBe(TEASER_TITLE);
      expect(withDescription["organizer_name"]).toBe("Hostile Organizer Display");
      expect(joined(withDescription["titleSpans"])).toBe(TEASER_TITLE);
      expect(joined(withDescription["passage"])).toBe(TEASER_DESCRIPTION);
      expect(withDescription["goingCount"]).toBe(2);
      expect(withDescription["goingOccupancy"]).toBe(3);

      for (const [eventKey, title, spans] of [
        [
          "no-description-b",
          "Teaser Night Two",
          [
            { text: "Teaser", match: true },
            { text: " Night Two", match: false },
          ],
        ],
        [
          "empty-description-c",
          "Teaser Night Three",
          [
            { text: "Teaser", match: true },
            { text: " Night Three", match: false },
          ],
        ],
      ] as const) {
        const row = rowByKey(payload.rows, eventKey);
        expect(sortedKeys(row), `${eventKey} keys`).toEqual(
          [...BASE_ROW_KEYS, "titleSpans"].sort(),
        );
        expect(row["title"]).toBe(title);
        expect(row["titleSpans"]).toEqual(spans);
      }

      expect(bytes).not.toContain('"description"');
      expect(bytes).not.toContain('"createdBy"');
      assertNoMemberBytes(bytes, "GET /events/past (q=teaser)", ['"createdBy"']);
      expect(headers["cache-control"]).toBe("private, no-store");
      expect(headers["x-two-past-cacheable"]).toBe("false");
      expect(headers["vary"]).toBeUndefined();
    });

    it("bounds a long supplementary-code-point passage to 320 code points with ellipses", async () => {
      const { payload, bytes } = await servedArchive([longDescriptionRow()], "?q=needle");

      expect(payload.q).toBe("needle");
      expect(payload.rows).toHaveLength(1);
      const row = rowByKey(payload.rows, "long-description-d");
      expect(sortedKeys(row)).toEqual([...BASE_ROW_KEYS, "passage", "titleSpans"].sort());
      expect(row["titleSpans"]).toEqual([
        { text: "Archive ", match: false },
        { text: "Needle", match: true },
        { text: " Night", match: false },
      ]);

      const passage = row["passage"] as { text: string; match: boolean }[];
      const fullPoints = Array.from(LONG_DESCRIPTION).length;
      const excerpt = joined(passage);
      expect(fullPoints).toBeGreaterThan(500);
      expect(Array.from(excerpt).length).toBeLessThanOrEqual(320);
      expect(Array.from(excerpt).length).toBeGreaterThan(300);
      expect(excerpt, "passage split a surrogate pair").not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      expect(passage[0]).toEqual({ text: "…", match: false });
      expect(passage[passage.length - 1]).toEqual({ text: "…", match: false });
      expect(passage.filter((segment) => segment.match)).toEqual([{ text: "needle", match: true }]);
      expect(bytes).not.toContain(LONG_DESCRIPTION);
      expect(bytes).not.toContain('"description"');
      assertNoMemberBytes(bytes, "GET /events/past (q=needle)", ['"createdBy"']);
    });
  });
});

describe("Kit GET /events anonymous payload", () => {
  it("renders hostile rows to HTML with no member bytes", async () => {
    const upcoming = [
      {
        ...hostileEventRow({ id: 7 }),
        goingCount: 2,
        goingOccupancy: 3,
      } as unknown as PublicEvent,
    ];
    const setHeaders = vi.fn();
    const data = await loadEventsPage({
      env: baseEnv() as never,
      url: new URL("https://example.test/events"),
      method: "GET",
      island: false,
      request: new Request("https://example.test/events"),
      setHeaders,
      deleteJoinCookie: () => {},
      dbForFn: async () => ({}) as never,
      sessionForFn: async () => null,
      journeyForFn: async () => null,
      modelForFn: async () => ({
        state: { view: "list", month: "2026-10", q: "", past: false, page: 1 },
        upcoming,
        past: [],
        zone: "Europe/London",
        totalPages: 1,
        emptyState: null,
        robots: undefined,
        discordFailed: false,
        games: [],
        gameFilter: null,
      }),
      discordForFn: () => ({ upcoming: async () => [], lastReadFailed: () => false }) as never,
    });
    const rendered = await renderEventsHtml(data, {});

    expect(rendered.body).toContain("Hostile Teaser Title zz9 \u6F22\u5B57");

    assertNoMemberBytes(rendered.body, "GET /events");
  });

  it("binding returns the rendered body verbatim (no binding-added bytes)", async () => {
    const { readFileSync } = await import("node:fs");
    const { URL: NodeURL } = await import("node:url");
    const source = readFileSync(
      new NodeURL("../web/src/routes/events/+server.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("new Response(rendered.body");
  });
});

describe("Kit game share anonymous payload", () => {
  it("serves a published title as PNG without member fields and renders only for GET", async () => {
    const slug = "example-game";
    const path = `/games/${slug}/share.png`;
    let game: { name: string; allowlisted: boolean } | undefined = {
      name: "Published Game",
      allowlisted: true,
    };
    const execute = vi.fn(async (query: SQL) => {
      expect(new PgDialect().sqlToQuery(query)).toMatchObject({
        sql: "SELECT name FROM games WHERE slug = $1 AND allowlisted AND fetched_at IS NOT NULL",
        params: [slug],
      });
      return game?.allowlisted
        ? [{ name: game.name, memberId: PROBE_SNOWFLAKE, username: PROBE_USERNAME }]
        : [];
    });
    const icon = new Uint8Array(readFileSync(join(root, "public/icons/icon-192.png")));
    const fetch = vi.fn(async () => new Response(icon));
    useEnv(baseEnv({ IGDB_GAMES_ENABLED: "true", ADMIN_DB: { execute }, ASSETS: { fetch } }));
    const request = (method: string) =>
      new Request(`${baseEnv().APP_URL}${path}`, {
        method,
        headers: { cookie: `__Host-two_session=${PROBE_SESSION}` },
      });
    const share = (method: string) =>
      loads.gameShare({ request: request(method), params: { slug } });

    const head = await share("HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    const png = await share("GET");
    const bytes = Buffer.from(await png.arrayBuffer());
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("cache-control")).toBe("no-store");
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
    expect(execute).toHaveBeenCalledTimes(2);
    assertNoMemberBytes(bytes.toString("latin1"), path);

    const warm = await share("GET");
    expect(warm.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await warm.arrayBuffer())).toEqual(bytes);
    expect(execute).toHaveBeenCalledTimes(3);

    game.name = "Renamed Game";
    const renamed = await share("GET");
    const renamedBytes = Buffer.from(await renamed.arrayBuffer());
    expect(renamed.status).toBe(200);
    expect(renamedBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(renamedBytes.equals(bytes)).toBe(false);
    expect(execute).toHaveBeenCalledTimes(4);

    for (const unavailable of [{ name: game.name, allowlisted: false }, undefined]) {
      game = unavailable;
      for (const method of ["GET", "GET", "HEAD"]) {
        const reads = execute.mock.calls.length;
        const response = await share(method);
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(execute).toHaveBeenCalledTimes(reads + 1);
      }
    }
  });
});

describe("Kit game Markdown anonymous payload", () => {
  const [fixture] = catalogPayloads;
  const slug = "example-game";
  const origin = "https://next.example.test";
  const canonical = `${origin}${fixture.path}`;
  const markdown = `${canonical}.md`;
  const args = (request: Request, requestedSlug = slug) => ({
    request,
    params: { slug: requestedSlug },
  });

  it("advertises a working alternate in the game document head", async () => {
    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const renderer = await createKitSsrRenderer("web/src/routes/games/[slug]/+page.svelte");
    useEnv(baseEnv({ [fixture.flag]: "true", ADMIN_DB: { execute: async () => [fixture.row] } }));
    try {
      const data = await loads.gameLoad({ ...guestArgs(canonical), params: { slug } });
      const html = renderer.renderPage(data);
      const head = html.split("</head>")[0];
      const alternate = head?.match(
        /<link rel="alternate" type="text\/markdown"[^>]+href="([^"]+)"/,
      );
      expect(alternate?.[1]).toBe(`${fixture.path}.md`);
      const response = await loads.gameMarkdown(args(new Request(new URL(alternate![1]!, origin))));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("# Example Game");
    } finally {
      renderer.cleanup();
    }
  });

  it("serves public facts and canonical GET and HEAD from a single read even when stale", async () => {
    const execute = vi.fn(async (_query: SQL) => [
      {
        ...fixture.row,
        stale: true,
        summary: "Players select from a roster.\n<em>\n[example](https://elsewhere.example)",
        developers: ["Fixture Studio"],
        publishers: ["Fixture Publisher"],
        igdb_slug: fixture.row.details.igdbSlug,
        session: PROBE_SESSION,
      },
    ]);
    useEnv(
      baseEnv({
        [fixture.flag]: "true",
        GDA_ENABLED: "true",
        GDA_API_URL: "https://game-data.example.test",
        GDA_API_KEY: PROBE_SESSION,
        DEALS_HUB_ENABLED: "true",
        GAME_REVIEWS_ENABLED: "true",
        ADMIN_DB: { execute },
      }),
    );
    const fetch = vi.fn(() => {
      throw new Error("unexpected upstream fetch");
    });
    vi.stubGlobal("fetch", fetch);
    const get = await loads.gameMarkdown(args(new Request(`${markdown}?ref=example`)));
    const head = await loads.gameMarkdownHead(args(new Request(markdown, { method: "HEAD" })));
    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
    expect(head.headers).toEqual(get.headers);
    expect(get.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(get.headers.get("cache-control")).toBe("no-store");
    expect(get.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(get.headers.get("link")).toBe(`<${canonical}>; rel="canonical"`);
    expect(get.headers.get("etag")).toBeTruthy();
    expect(await head.text()).toBe("");
    const body = await get.text();
    for (const line of [
      "# Example Game",
      `Canonical: <${canonical}>`,
      "Players select\u2060 from a roster. \\<em> \\[example\\](https://elsewhere.example)",
      "- Platforms: PC (Microsoft Windows)",
      "- Genres: Adventure",
      "- Developer: Fixture Studio",
      "- Publisher: Fixture Publisher",
      "- First release: 2025-02-01",
      "[View on IGDB.com](https://www.igdb.com/games/example-game--1)",
    ])
      expect(body).toContain(line);
    assertNoMemberBytes(body, markdown);

    expect(execute).toHaveBeenCalledTimes(2);
    const dialect = new PgDialect();
    for (const [query] of execute.mock.calls) {
      const { sql, params } = dialect.sqlToQuery(query);
      expect(sql.trim()).toMatch(/^SELECT name, summary, platforms, genres, release_date::text/);
      expect(sql).toMatch(/FROM games WHERE slug = \$1 AND allowlisted AND fetched_at IS NOT NULL/);
      expect(params).toEqual([slug]);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(shared().pending).toHaveLength(0);
  });

  it("refuses malformed, unknown and unpublished game paths with noindex", async () => {
    const execute = vi.fn(async () => []);
    const expectRefusal = async (response: Response) => {
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(response.headers.get("cache-control")).toBe("no-store");
    };
    useEnv(baseEnv({ ADMIN_DB: { execute } }));
    await expectRefusal(await loads.gameMarkdown(args(new Request(markdown))));
    useEnv(baseEnv({ [fixture.flag]: "true", ADMIN_DB: { execute } }));
    await expectRefusal(
      await loads.gameMarkdown(args(new Request(`${origin}/games/Bad.md`), "Bad")),
    );
    await expectRefusal(await loads.gameMarkdown(args(new Request(markdown), "mismatch")));
    expect(execute).not.toHaveBeenCalled();

    await expectRefusal(await loads.gameMarkdown(args(new Request(markdown))));
    const head = await loads.gameMarkdownHead(args(new Request(markdown, { method: "HEAD" })));
    await expectRefusal(head);
    expect(await head.text()).toBe("");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("credits IGDB when an older published row has no valid provider slug", async () => {
    const appUrl = "https://togetherweown.com";
    useEnv(
      baseEnv({
        APP_URL: appUrl,
        [fixture.flag]: "true",
        ADMIN_DB: { execute: async () => [{ ...fixture.row, igdb_slug: "//elsewhere.example" }] },
      }),
    );
    const response = await loads.gameMarkdown(args(new Request(`${appUrl}${fixture.path}.md`)));
    expect(response.status).toBe(200);
    expect(response.headers.has("x-robots-tag")).toBe(false);
    const body = await response.text();
    expect(body).toContain("[View on IGDB.com](https://www.igdb.com)");
    expect(body).not.toContain("elsewhere.example");
  });
});

describe("Kit catalog anonymous payloads", () => {
  it.each([
    ["HEAD", 0],
    ["GET", 1],
  ])(
    "GET /games/:slug as %s serves a stale allowlisted game with %i hydration writes",
    async (method, writes) => {
      const [game] = catalogPayloads;
      const url = `https://next.example.test${game.path}`;
      const community = { owned: 10 };
      const execute = vi
        .fn<(query: SQL) => Promise<unknown[]>>()
        .mockResolvedValueOnce([{ ...game.row, stale: true, steam_app_id: 620, community }])
        .mockResolvedValue([]);
      const upstream = vi.fn(async () => new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", upstream);
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          STEAM_LINKING_ENABLED: "true",
          GAME_EXTRAS_ENABLED: "true",
          GDA_ENABLED: "true",
          GDA_API_URL: "https://game-data.example.test",
          GDA_API_KEY: "fixture-key",
          ADMIN_DB: { execute },
        }),
      );
      const setHeaders = vi.fn();
      const data = await loads.gameLoad({
        ...guestArgs(url),
        request: new Request(url, { method }),
        params: { slug: "example-game" },
        setHeaders,
      });
      expect(data).toMatchObject({ name: game.row.name, canonical: url, community });
      expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });

      const dialect = new PgDialect();
      const statements = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query).sql);
      expect(
        statements.filter((query) => query.includes("INSERT INTO igdb_sync_queue")),
      ).toHaveLength(writes);
      expect(
        statements.filter((query) => query.includes("INSERT INTO game_page_views")),
      ).toHaveLength(writes);
      expect(shared().pending).toHaveLength(writes * 2);
      expect(upstream).toHaveBeenCalledTimes(writes);
      if (method === "HEAD") expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["HEAD", true, 1],
    ["GET", true, 1],
    ["HEAD", false, 0],
  ])(
    "GET /games/:slug as %s refuses an unapproved game or a disabled catalog (enabled=%s)",
    async (method, enabled, reads) => {
      const url = "https://next.example.test/games/unapproved-game";
      const execute = vi.fn().mockResolvedValue([]);
      useEnv(baseEnv({ IGDB_GAMES_ENABLED: String(enabled), ADMIN_DB: { execute } }));
      await expect(
        loads.gameLoad({
          ...guestArgs(url),
          request: new Request(url, { method }),
          params: { slug: "unapproved-game" },
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(execute).toHaveBeenCalledTimes(reads);
      expect(shared().pending).toHaveLength(0);
    },
  );

  for (const { load, path, flag, row, expected } of catalogPayloads) {
    it(`GET ${path} exposes only the public catalog projection`, async () => {
      const canonical = `https://next.example.test${path}`;
      const session = { id: PROBE_SNOWFLAKE, username: PROBE_USERNAME, token: PROBE_SESSION };
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(catalogPayloads[1].row.observed_at));
      useEnv(baseEnv({ [flag]: "true", ADMIN_DB: { execute: async () => [{ ...row, session }] } }));
      const data = await loads[load]({
        ...guestArgs(canonical),
        params: { slug: "example-game" },
        locals: { session },
      });
      expect(data).toEqual({ ...expected, canonical, jsonLd: expect.any(String) });
      const {
        "@graph": [breadcrumb, structured],
      } = JSON.parse((data as { jsonLd: string }).jsonLd);
      expect(breadcrumb).toMatchObject({ "@type": "BreadcrumbList" });
      expect(structured).toMatchObject({
        "@type": load === "gameLoad" ? "VideoGame" : "CollectionPage",
        url: canonical,
      });
      if (load === "gameLoad") expect(structured).not.toHaveProperty("offers");
      assertNoMemberBytes(serializePayload(data), path);
    });
  }

  it.each([
    ["true", "true", "/games"],
    ["true", "false", "/games"],
    ["false", "true", "/deals?view=games"],
    ["false", "false", null],
  ])(
    "GET /games/:slug uses the available Games breadcrumb (index=%s, deals=%s)",
    async (index, deals, gamesPath) => {
      const [game, deal] = catalogPayloads;
      const origin = "https://next.example.test";
      const canonical = `${origin}${game.path}`;
      const execute = vi
        .fn()
        .mockResolvedValueOnce([{ ...game.row, offers: deals === "true" ? [deal.row] : [] }])
        .mockResolvedValueOnce([]);
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          GAMES_INDEX_ENABLED: index,
          DEALS_HUB_ENABLED: deals,
          ADMIN_DB: { execute },
        }),
      );
      const data = await loads.gameLoad({
        ...guestArgs(`${canonical}?ref=catalog`),
        params: { slug: "example-game" },
      });
      const {
        "@graph": [breadcrumb, structured],
      } = JSON.parse(data.jsonLd as string);
      expect(breadcrumb).toEqual({
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${origin}/` },
          ...(gamesPath
            ? [{ "@type": "ListItem", position: 2, name: "Games", item: `${origin}${gamesPath}` }]
            : []),
          {
            "@type": "ListItem",
            position: gamesPath ? 3 : 2,
            name: "Example Game",
            item: canonical,
          },
        ],
      });
      expect(data.canonical).toBe(canonical);
      expect(structured).toMatchObject({ "@id": `${canonical}#game`, url: canonical });
      if (deals === "true") {
        expect(structured).toMatchObject({
          "@type": ["VideoGame", "Product"],
          offers: {
            "@type": "AggregateOffer",
            offerCount: 1,
            offers: [{ price: 19.99, priceCurrency: "USD" }],
          },
        });
      } else {
        expect(structured["@type"]).toBe("VideoGame");
        expect(structured).not.toHaveProperty("offers");
      }
    },
  );

  describe("Game Data metadata", () => {
    const [game] = catalogPayloads;
    const { name: localName, genres: localGenres, platforms: localPlatforms } = game.row;
    let renderer: Awaited<ReturnType<typeof createKitSsrRenderer>>;

    beforeAll(async () => {
      const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
      renderer = await createKitSsrRenderer("web/src/routes/games/[slug]/+page.svelte");
    }, 120_000);

    afterAll(() => renderer?.cleanup());

    it.each([
      {
        scenario: "replaces blank metadata with catalog fields",
        name: " \t\n",
        genres: ["", "\u00A0"],
        platforms: [" \n"],
        expected: { name: localName, genre: localGenres, gamePlatform: localPlatforms },
      },
      {
        scenario: "keeps usable labels in mixed lists alongside a catalog title",
        name: "\u00A0",
        genres: ["", " Strategy ", "  ", "Simulator"],
        platforms: ["\t", "Linux", "macOS ", ""],
        expected: {
          name: localName,
          genre: ["Strategy", "Simulator"],
          gamePlatform: ["Linux", "macOS"],
        },
      },
      {
        scenario: "falls back on just the list with no usable labels",
        name: " Upstream Game ",
        genres: ["\t"],
        platforms: ["", "Linux", "\n"],
        expected: { name: "Upstream Game", genre: localGenres, gamePlatform: ["Linux"] },
      },
      {
        scenario: "serves valid upstream metadata",
        name: "Upstream Game",
        genres: ["Strategy"],
        platforms: ["Linux"],
        expected: { name: "Upstream Game", genre: ["Strategy"], gamePlatform: ["Linux"] },
      },
    ])("GET /games/:slug $scenario", async ({ name, genres, platforms, expected }) => {
      const fetcher = vi.fn(async () =>
        Response.json({
          data: {
            id: "gda-game",
            slug: "gda-game",
            external_ids: { igdb: [String(game.row.igdb_id)] },
            display: { name, metadata: { genres, platforms, first_release_date: 1735689600 } },
          },
        }),
      );
      vi.stubGlobal("fetch", fetcher);
      const session = { id: PROBE_SNOWFLAKE, username: PROBE_USERNAME, token: PROBE_SESSION };
      useEnv(
        baseEnv({
          [game.flag]: "true",
          ADMIN_DB: { execute: async () => [{ ...game.row, session }] },
          GDA_ENABLED: "true",
          GDA_API_URL: "https://gda.example.test",
          GDA_API_KEY: "fixture",
        }),
      );
      const url = `https://next.example.test${game.path}`;
      const data = await loads.gameLoad({
        ...guestArgs(url),
        params: { slug: "example-game" },
        locals: { session },
      });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        `https://gda.example.test/v1/games/external/igdb/${game.row.igdb_id}?view=display`,
        expect.any(Object),
      );

      const html = renderer.renderPage(data);
      assertNoMemberBytes(serializePayload(data), game.path);
      assertNoMemberBytes(html, game.path);
      const page = elements(parse(html));
      const heading = page.find((el) => el.tagName === "h1");
      const fact = (label: string) => {
        const term = page.find((el) => el.tagName === "dt" && textOf(el) === label);
        const description = term?.parentNode?.childNodes.find(
          (node) => "tagName" in node && node.tagName === "dd",
        );
        return description && textOf(description);
      };
      expect(heading && textOf(heading)).toBe(expected.name);
      expect(fact("Genres")).toBe(expected.genre.join(", "));
      expect(fact("Platforms")).toBe(expected.gamePlatform.join(", "));
      const script = page.find((el) => attr(el, "data-testid") === "catalog-jsonld");
      expect(JSON.parse(script ? textOf(script) : "")["@graph"][1]).toMatchObject({
        "@type": "VideoGame",
        ...expected,
        datePublished: "2025-01-01",
      });
    });
  });

  it("GET /games/:slug with reviews on gives a guest published reviews only", async () => {
    const [game] = catalogPayloads;
    const queries: string[] = [];
    const review = ["0f8fad5b-d9cb-469f-a165-70867728950e", 4, "Fun", "2026-12-01T00:00:00Z"];
    const db = drizzle(async (query: string) => {
      queries.push(query);
      return { rows: query.includes("game_reviews") ? [[...review, 3, "4"]] : [game!.row] };
    });
    useEnv(baseEnv({ [game!.flag]: "true", GAME_REVIEWS_ENABLED: "true", ADMIN_DB: db }));
    const url = `https://next.example.test${game!.path}?review=saved`;
    const data = await loads.gameLoad({ ...guestArgs(url), params: { slug: "example-game" } });
    expect((data as { reviewNotice: string }).reviewNotice).toMatch(/^Review saved\./);
    expect((data as { reviews: unknown }).reviews).toEqual({
      score: { average: 4, count: 3 },
      reviews: [
        { id: review[0], rating: 4, body: "Fun", createdAt: new Date(review[3] as string) },
      ],
      writer: false,
      own: null,
    });
    expect(queries.filter((q) => q.includes("game_reviews")).join()).not.toMatch(/member_id/);
    assertNoMemberBytes(serializePayload(data), game!.path);
  });

  it("GET /games/:slug links genres to their landing pages only behind the collections flag", async () => {
    const [game] = catalogPayloads;
    const row = { ...game!.row, genres: ["Adventure", "Role-playing (RPG)", "Unlisted"] };
    const genreLinks = async (collections: string) => {
      useEnv(
        baseEnv({
          [game!.flag]: "true",
          GAMES_INDEX_ENABLED: "true",
          GAMES_FILTERS_ENABLED: "true",
          GAMES_COLLECTIONS_ENABLED: collections,
          ADMIN_DB: drizzle(async () => ({ rows: [row] })),
        }),
      );
      const url = `https://next.example.test${game!.path}`;
      const data = await loads.gameLoad({ ...guestArgs(url), params: { slug: "example-game" } });
      return (data as { genreLinks: unknown }).genreLinks;
    };
    expect(await genreLinks("true")).toEqual([
      { genre: "Adventure", href: "/games?genre=Adventure" },
      { genre: "Role-playing (RPG)", href: "/games?genre=Role-playing+%28RPG%29" },
      { genre: "Unlisted", href: null },
    ]);
    expect(await genreLinks("false")).toBeNull();
  });

  it("GET /games/:slug with reviews on gives each member only their own unpublished review", async () => {
    const [game] = catalogPayloads;
    const store = createMemorySessionStore();
    const own: Record<string, string> = {
      "111111111111111111": "A pending",
      "222222222222222222": "B hidden",
    };
    const cookies: Record<string, string> = {};
    const expiresAt = new Date(Date.now() + 3_600_000);
    const memberRow = { username: "m", avatar: null, member: true, moderator: false, expiresAt };
    for (const userId of Object.keys(own)) {
      const token = newSessionToken();
      await store.create({ ...memberRow, tokenHash: await hashToken(token), userId });
      const secret = String(baseEnv().SESSION_SECRET);
      cookies[userId] = (
        await serializeSigned("__Host-two_session", token, secret, { path: "/", secure: true })
      ).split(";")[0]!;
    }
    const db = drizzle(async (query: string, params: unknown[]) => {
      const owner = params.find((p): p is string => typeof p === "string" && p in own);
      if (!query.includes("game_reviews")) return { rows: [game!.row] };
      const ownRow = ["0f8fad5b-d9cb-469f-a165-70867728950e", 2, owner && own[owner], "pending"];
      if (query.includes("own_review")) {
        return { rows: [[...Array(6).fill(null), ...(owner ? ownRow : Array(4).fill(null))]] };
      }
      return { rows: owner ? [ownRow] : [] };
    });
    const load = async (cookie: string, sessions: unknown = store) => {
      const flags = { [game!.flag]: "true", GAME_REVIEWS_ENABLED: "true" };
      useEnv(baseEnv({ ...flags, ADMIN_DB: db, SESSION_STORE: sessions }));
      const url = `https://next.example.test${game!.path}`;
      const args = guestArgs(url);
      const request = new Request(url, { headers: { cookie } });
      const data = await loads.gameLoad({ ...args, request, params: { slug: "example-game" } });
      return {
        reviews: (data as { reviews: { writer: boolean; own: { body: string } | null } }).reviews,
        bytes: serializePayload(data),
      };
    };
    for (const [userId, body] of Object.entries(own)) {
      const { reviews, bytes } = await load(cookies[userId]!);
      expect([reviews.writer, reviews.own?.body]).toEqual([true, body]);
      for (const other of Object.keys(own)) expect(bytes).not.toContain(other);
      expect(bytes).not.toContain(Object.values(own).find((b) => b !== body));
    }
    const guest = { writer: false, own: null };
    expect((await load("")).reviews).toMatchObject(guest);
    const failing = { ...store, statusHash: () => Promise.reject(new Error("timeout")) };
    expect((await load(cookies["111111111111111111"]!, failing)).reviews).toMatchObject(guest);
  });

  it("times enabled game reviews without logging review content", async () => {
    const [game] = catalogPayloads;
    const body = "fixture-review-body";
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const db = drizzle(async (query: string) => {
      if (!query.includes("game_reviews")) return { rows: [game.row] };
      now += 17;
      return { rows: [["fixture-review-id", 4, body, "2026-12-01T00:00:00Z", 1, "4"]] };
    });
    useEnv(baseEnv({ IGDB_GAMES_ENABLED: "true", GAME_REVIEWS_ENABLED: "true", ADMIN_DB: db }));
    const request = new Request("https://next.example.test/games/example-game");
    await loads.observeHttpRequest(
      request,
      undefined,
      async () => {
        const data = await loads.gameLoad({
          ...guestArgs(request.url),
          request,
          params: { slug: "example-game" },
        });
        expect(data.reviews).toMatchObject({ reviews: [{ body }] });
        return new Response();
      },
      "/games/[slug]",
    );
    expect(log).toHaveBeenCalledOnce();
    const [line] = log.mock.calls[0]!;
    expect(JSON.parse(line).game_detail_phase_ms).toEqual({ catalog: 0, reviews: 17 });
    expect(line).not.toContain(body);
    expect(line).not.toContain("fixture-review-id");
  });

  it.each(["GET", "HEAD"])(
    "GET /games/:slug and HEAD keep the catalog payload public with correlated timing (%s)",
    async (method) => {
      const [game] = catalogPayloads;
      const slug = "fixture-timing-game";
      const origin = "https://next.example.test";
      const url = new URL(`/games/${slug}?review=fixture-query`, origin);
      const requestId = "0123456789abcdef-IAD";
      const request = new Request(url, { method, headers: { "cf-ray": requestId } });
      const route = { id: "/games/[slug]" };
      const providerKey = "fixture-provider-credential";
      const providerId = "fixture-provider-id";
      const providerName = "Fixture Provider Payload";
      const igdbId = 2398471;
      const steamAppId = 7654321;
      const steamDetails = { platforms: { windows: true } };
      const withProvider = method === "GET";
      let now = 100;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const fetcher = vi.fn(async () => {
        now += 25;
        return Response.json({
          data: {
            id: providerId,
            slug: "fixture-provider-slug",
            external_ids: { igdb: [String(igdbId)] },
            display: { name: providerName },
          },
        });
      });
      vi.stubGlobal("fetch", fetcher);
      const execute = vi.fn(async (query: SQL) => {
        const { sql } = new PgDialect().sqlToQuery(query);
        if (sql.includes("FROM games game WHERE")) {
          now += 65_000;
          return [
            {
              ...game.row,
              igdb_id: igdbId,
              steam_app_id: steamAppId,
              steam_store: sql.includes("FROM game_steam_store_details") ? steamDetails : null,
              member_id: PROBE_SNOWFLAKE,
            },
          ];
        }
        return [];
      });
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          GAME_EXTRAS_ENABLED: "true",
          GDA_ENABLED: "true",
          GDA_API_URL: "https://provider.example.test",
          GDA_API_KEY: providerKey,
          ADMIN_DB: { execute },
        }),
      );
      const response = await loads.observeHttpRequest(
        request,
        undefined,
        () =>
          loads.dispatchHookRequest(
            { request, url, route },
            {
              appUrl: origin,
              catalog: { games: "true" },
              honoFetch: () => {
                throw new Error("Expected the Kit game route");
              },
              resolve: async (event) => {
                const data = await loads.gameLoad({
                  ...guestArgs(url.href),
                  request: event.request,
                  locals: event.locals as Record<string, unknown>,
                  params: { slug },
                });
                expect(data.name).toBe(withProvider ? providerName : game.row.name);
                expect(data.steamStore).toEqual(
                  withProvider ? { appId: steamAppId, ...steamDetails } : undefined,
                );
                assertNoMemberBytes(serializePayload(data), url.pathname);
                return new Response("game detail fixture");
              },
            },
          ),
        loads.kitLogRoute(route),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBe(requestId);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(fetcher).toHaveBeenCalledTimes(withProvider ? 1 : 0);
      expect(execute).toHaveBeenCalledTimes(withProvider ? 2 : 1);
      expect(log).toHaveBeenCalledOnce();
      const [line] = log.mock.calls[0]!;
      assertNoMemberBytes(line, url.pathname);
      const record = JSON.parse(line);
      expect(record).toMatchObject({
        event: "http.request",
        request_id: requestId,
        route: "/games/[slug]",
        method,
        status: 200,
      });
      expect(record.game_detail_phase_ms).toEqual(
        withProvider ? { catalog: 60_000, game_data: 25 } : { catalog: 60_000 },
      );
      for (const needle of [
        slug,
        "fixture-query",
        igdbId,
        steamAppId,
        providerId,
        providerName,
        providerKey,
      ]) {
        expect(line).not.toContain(String(needle));
      }
    },
  );

  it.each([true, false])("GET /games stats need Steam settings (%s)", async (steamSettings) => {
    const canonical = "https://next.example.test/games/example-game";
    const [game, deal] = catalogPayloads;
    const setHeaders = vi.fn();
    const community = { owned: 10 };
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ ...game.row, offers: [deal.row], community }])
      .mockResolvedValueOnce([]);
    useEnv(
      baseEnv({
        IGDB_GAMES_ENABLED: "true",
        DEALS_HUB_ENABLED: "true",
        STEAM_LINKING_ENABLED: String(steamSettings),
        ADMIN_DB: { execute },
      }),
    );
    const data = (await loads.gameLoad({
      ...guestArgs(canonical),
      params: { slug: "example-game" },
      setHeaders,
    })) as { jsonLd: string };
    expect(data).toMatchObject({
      about:
        "IGDB lists Example Game under Adventure. Listed platforms include PC (Microsoft Windows).",
      crossplay: { href: "/tools/crossplay-checker" },
      hasAffiliateLinks: true,
      deals: deal.expected.deals,
      community: steamSettings ? community : null,
    });
    const structured = JSON.parse(data.jsonLd)["@graph"][1];
    expect(structured).toMatchObject({
      "@type": ["VideoGame", "Product"],
      offers: { "@type": "AggregateOffer", lowPrice: 19.99, priceCurrency: "USD", offerCount: 1 },
    });
    expect(structured.offers.offers[0]).toMatchObject({ price: 19.99, priceCurrency: "USD" });
    expect(execute).toHaveBeenCalledTimes(2);
    if (steamSettings) expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });
    else expect(setHeaders).not.toHaveBeenCalled();
    assertNoMemberBytes(serializePayload(data), "/games/example-game");
  });

  it.each([
    ["https://next.example.test", true, true, true, true],
    ["https://next.example.test", false, true, true, false],
    ["https://mirror.example.test", true, true, true, false],
    ["https://next.example.test", true, true, false, true],
    ["https://next.example.test", true, false, true, false],
  ])(
    "GET /games/:slug from %s with Steam %s, ranks %s, index %s publishes Community ranks %s",
    async (from, steam, ranksEnabled, indexEnabled, members) => {
      const [game] = catalogPayloads;
      const at = "2026-12-01T00:00:00.000Z";
      const rank = (scope: string, metric: string, value: string) => ({
        scope,
        metric,
        rank: value,
        observed_at: at,
      });
      const execute = vi.fn(async (query: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(query);
        if (sql.includes("INSERT INTO game_page_views")) return [];
        const ranks = params.includes("rank_steam_most_played")
          ? [
              rank("global", "rank_steam_most_played", "3"),
              rank("global", "rank_steam_peak_players", "7"),
              rank("global", "rank_steam_top_sellers", "5"),
            ]
          : [];
        if (params.includes("rank_community_most_wanted")) {
          ranks.push(rank("community", "rank_community_most_wanted", "42"));
          ranks.push(rank("community", "rank_community_trending", "201"));
          ranks.push(rank("community", "rank_community_owned", "1001"));
        }
        return [{ ...game.row, offers: [], ranks }];
      });
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          GAME_RANKS_ENABLED: String(ranksEnabled),
          GAMES_INDEX_ENABLED: String(indexEnabled),
          STEAM_LINKING_ENABLED: String(steam),
          ADMIN_DB: { execute },
        }),
      );
      const setHeaders = vi.fn();
      const data = (await loads.gameLoad({
        ...guestArgs(`${from}/games/example-game`),
        params: { slug: "example-game" },
        setHeaders,
      })) as { ranks?: { global: object[]; community: object[] } };
      if (ranksEnabled) {
        expect(data.ranks?.global).toEqual([
          expect.objectContaining({
            key: "rank_steam_most_played",
            rank: 3,
            source: "Steam Charts",
            sortHref: undefined,
          }),
          expect.objectContaining({
            key: "rank_steam_peak_players",
            rank: 7,
            sortHref: indexEnabled ? "/games?sort=most-played" : undefined,
          }),
          expect.objectContaining({
            key: "rank_steam_top_sellers",
            rank: 5,
            source: "Steam Charts",
            sortHref: indexEnabled ? "/games?sort=top-sellers" : undefined,
          }),
        ]);
        expect(data.ranks?.community).toEqual(
          members
            ? [
                expect.objectContaining({
                  key: "rank_community_most_wanted",
                  tier: 100,
                  sortHref: indexEnabled ? "/games?sort=most-wanted" : undefined,
                }),
                expect.objectContaining({
                  key: "rank_community_trending",
                  tier: 250,
                  sortHref: undefined,
                }),
              ]
            : [],
        );
        expect(serializePayload(data.ranks)).not.toMatch(/\b42\b|\b201\b|1001/);
      } else {
        expect(data).not.toHaveProperty("ranks");
      }
      expect(data).not.toHaveProperty("igdbId");
      expect(execute).toHaveBeenCalledTimes(2);
      const { sql, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
      expect(sql.includes("FROM game_member_stats stat")).toBe(ranksEnabled);
      expect(params.includes("rank_community_most_wanted")).toBe(members);
      expect(setHeaders.mock.calls).toEqual(members ? [[{ "cache-control": "no-store" }]] : []);
      assertNoMemberBytes(serializePayload(data), "/games/example-game");
    },
  );

  it.each([
    ["credited rank", "GET", true, true, 2],
    ["default off", "GET", true, true, 1],
    ["GDA off", "GET", false, true, 0],
    ["ranks off", "GET", true, false, 1],
    ["HEAD", "HEAD", true, true, 0],
    ["lookup mismatch", "GET", true, true, 1],
    ["rank mismatch", "GET", true, true, 2],
    ["rank unavailable", "GET", true, true, 2],
  ] as const)(
    "GET /games/:slug keeps local rank behavior around GDA (%s)",
    async (state, method, gdaEnabled, ranksEnabled, calls) => {
      const [game] = catalogPayloads;
      const at = new Date(Date.now() - 3_600_000).toISOString();
      const ranks = [
        { scope: "global", metric: "rank_igdb_popularity", rank: "8", observed_at: at },
        { scope: "global", metric: "rank_steam_most_played", rank: "3", observed_at: at },
        { scope: "global", metric: "rank_steam_peak_players", rank: "7", observed_at: at },
        { scope: "community", metric: "rank_community_most_wanted", rank: "42", observed_at: at },
      ];
      const execute = vi
        .fn()
        .mockResolvedValueOnce([{ ...game.row, offers: [], ranks }])
        .mockResolvedValue([]);
      const gdaKey = "fixture-customer-key";
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json({
          data: {
            id: gdaGameId,
            slug: "example-game",
            external_ids: { igdb: [state === "lookup mismatch" ? "17" : "42"] },
          },
        }),
      );
      const body = gdaRankResponse(at);
      if (state === "rank mismatch") body.data.global.game_id = "other-game";
      fetcher.mockResolvedValueOnce(
        state === "rank unavailable" ? new Response(null, { status: 503 }) : Response.json(body),
      );
      vi.stubGlobal("fetch", fetcher);
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          GAMES_INDEX_ENABLED: "true",
          GAME_RANKS_ENABLED: String(ranksEnabled),
          STEAM_LINKING_ENABLED: "true",
          GDA_GLOBAL_RANK_ENABLED: state === "default off" ? undefined : "true",
          GDA_ENABLED: String(gdaEnabled),
          GDA_API_URL: "https://gda.example.test",
          GDA_API_KEY: gdaKey,
          ADMIN_DB: { execute },
        }),
      );
      const url = "https://next.example.test/games/example-game";
      const setHeaders = vi.fn();
      const data = (await loads.gameLoad({
        ...guestArgs(url),
        request: new Request(url, { method }),
        params: { slug: "example-game" },
        setHeaders,
      })) as { ranks?: { blended?: object; global: object[]; community: object[] } };

      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
        [
          "https://gda.example.test/v1/games/external/igdb/42?view=display",
          `https://gda.example.test/v1/games/${gdaGameId}/rank`,
        ].slice(0, calls),
      );
      for (const [, init] of fetcher.mock.calls) {
        expect(init?.headers).toMatchObject({ authorization: `Bearer ${gdaKey}` });
      }
      expect(execute).toHaveBeenCalledTimes(1 + Number(method === "GET"));
      if (ranksEnabled) {
        const steam = expect.objectContaining({
          key: "rank_steam_most_played",
          label: "Steam Most Played",
          rank: 3,
          url: "https://store.steampowered.com/charts/mostplayed",
        });
        const peak = expect.objectContaining({
          key: "rank_steam_peak_players",
          rank: 7,
          sortHref: "/games?sort=most-played",
        });
        expect(data.ranks?.global).toEqual(
          state === "credited rank"
            ? [steam, peak]
            : [expect.objectContaining({ key: "rank_igdb_popularity", rank: 8 }), steam, peak],
        );
        expect(data.ranks?.community).toEqual([
          expect.objectContaining({
            key: "rank_community_most_wanted",
            tier: 100,
            sortHref: "/games?sort=most-wanted",
          }),
        ]);
        expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });
      } else {
        expect(data).not.toHaveProperty("ranks");
      }
      expect(data.ranks?.blended).toEqual(
        state === "credited rank"
          ? {
              rank: 12,
              observedAt: at,
              source: "Game Data API",
              notice: gdaRankCredit.notice,
            }
          : undefined,
      );
      expect(data).not.toHaveProperty("igdbId");
      const payload = serializePayload(data);
      expect(payload).not.toContain(gdaGameId);
      expect(payload).not.toContain(gdaKey);
      assertNoMemberBytes(payload, "/games/example-game");
    },
  );

  it.each([
    { appId: "620", withOffer: false, dealsEnabled: true, fallback: true },
    { appId: null, withOffer: false, dealsEnabled: true, fallback: false },
    { appId: "620", withOffer: true, dealsEnabled: true, fallback: false },
    { appId: "620", withOffer: false, dealsEnabled: false, fallback: false },
  ])(
    "GET /games/:slug projects the Steam fallback with mapping $appId, offer $withOffer and deals $dealsEnabled",
    async ({ appId, withOffer, dealsEnabled, fallback }) => {
      const [game, deal] = catalogPayloads;
      const execute = vi
        .fn()
        .mockResolvedValueOnce([
          { ...game.row, steam_app_id: appId, offers: withOffer ? [deal.row] : [] },
        ])
        .mockResolvedValueOnce([]);
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          DEALS_HUB_ENABLED: String(dealsEnabled),
          ADMIN_DB: { execute },
        }),
      );
      const data = await loads.gameLoad({
        ...guestArgs(`https://next.example.test${game.path}`),
        params: { slug: "example-game" },
      });
      if (fallback) {
        expect(data.steamFallbackUrl).toBe("https://store.steampowered.com/app/620/");
        expect(data.jsonLd).not.toContain('"offers"');
      } else {
        expect(data).not.toHaveProperty("steamFallbackUrl");
      }
      expect(data).not.toHaveProperty("steamStore");
      expect(execute).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [true, false, "GET"],
    [false, false, "GET"],
    [true, true, "GET"],
    [true, false, "HEAD"],
  ])(
    "GET /games/:slug Steam store details need the flag and GET (%s, read fails %s, %s)",
    async (flag, fails, method) => {
      const [game] = catalogPayloads;
      const details = { platforms: { windows: true }, metacritic: { score: 90, url: null } };
      const queries: string[] = [];
      const execute = vi.fn(async (query: SQL) => {
        const { sql } = new PgDialect().sqlToQuery(query);
        queries.push(sql);
        if (sql.includes("INSERT INTO game_page_views")) return [];
        const includesSteam =
          /FROM game_steam_store_details\s+WHERE app_id = game\.steam_app_id\b/.test(sql);
        if (includesSteam && fails) throw new Error("lock timeout");
        return [{ ...game.row, steam_app_id: "620", steam_store: includesSteam ? details : null }];
      });
      const read = flag && method === "GET";
      const on = read && !fails;
      const url = "https://next.example.test/games/example-game";
      useEnv(
        baseEnv({
          ...{ IGDB_GAMES_ENABLED: "true", GAME_EXTRAS_ENABLED: String(flag) },
          ADMIN_DB: { execute },
        }),
      );
      const data = await loads.gameLoad({
        ...guestArgs(url),
        request: new Request(url, { method }),
        params: { slug: "example-game" },
      });
      if (on) expect(data).toMatchObject({ steamStore: { appId: 620, ...details } });
      else expect(data).not.toHaveProperty("steamStore");
      expect(data).not.toHaveProperty("steamAppId");
      expect(queries[0]).toContain("FROM games game WHERE slug");
      expect(queries[0]!.includes("FROM game_steam_store_details")).toBe(read);
      expect(queries.filter((sql) => sql.includes("FROM games game WHERE slug"))).toHaveLength(
        fails ? 2 : 1,
      );
      expect(queries.filter((sql) => sql.includes("game_steam_store_details"))).toHaveLength(
        read ? 1 : 0,
      );
      expect(queries.filter((sql) => sql.includes("INSERT INTO game_page_views"))).toHaveLength(
        method === "GET" ? 1 : 0,
      );
    },
  );

  it("GET /deals redirects a verified sponsored offer with noindex", async () => {
    const offer = catalogPayloads[1];
    const url = `https://next.example.test/deals?out=${offer.row.id}&source=hub`;
    const setHeaders = vi.fn();
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute: async () => [offer.row] } }));
    await expect(loads.dealsLoad({ ...guestArgs(url), setHeaders })).rejects.toMatchObject({
      status: 302,
      location: offer.expected.deals[0].href,
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, nofollow" });
  });

  it.each([
    ["rejected selector", "GET", "?out=bad-selector&source=hub", "?1", "rejected", 404, 0],
    ["mixed store", "GET", "&store=humble", "?1", "rejected", 404, 0],
    ["missing offer", "GET", "", "?1", "unavailable", 404, 1],
    ["lookup error", "GET", "", "?1", "lookup_failed", 500, 1],
    ["verified offer", "GET", "", "?1", "redirected", 302, 1],
    ["passive navigation", "GET", "", "", undefined, 302, 1],
    ["HEAD", "HEAD", "", "?1", undefined, 302, 1],
  ] as const)(
    "GET /deals sponsored redirect telemetry and its controls (%s)",
    async (_case, method, query, activation, outcome, status, reads) => {
      const { row, expected } = catalogPayloads[1];
      const appUrl = "https://next.example.test";
      const lookupError = new Error("fixture database credential");
      const execute = vi.fn().mockResolvedValue(status === 404 ? [] : [row]);
      if (status === 500) execute.mockRejectedValue(lookupError);
      useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));

      const search = query.startsWith("?") ? query : `?out=${row.id}&source=hub${query}`;
      const url = new URL(`${appUrl}/deals${search}&url=https://merchant-override.example/`);
      const ray = "0123456789abcdef-IAD";
      const request = new Request(url, {
        method,
        headers: {
          "cf-ray": ray,
          "x-request-id": "untrusted-request-id",
          Cookie: "session=fixture-cookie",
          "Sec-Fetch-Mode": "navigate",
          ...(activation ? { "Sec-Fetch-User": activation } : {}),
        },
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const click = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const response = await loads.observeHttpRequest(
        request,
        undefined,
        () =>
          dispatchHookRequest(
            { url, request, route: { id: "/deals" }, locals: {} },
            {
              appUrl,
              catalog: { deals: "true" },
              honoFetch: vi.fn(),
              resolve: async () => {
                try {
                  await loads.dealsLoad({ ...guestArgs(url.href), request });
                  return new Response();
                } catch (error) {
                  if (error === lookupError) return new Response(null, { status: 500 });
                  if (outcome === "unavailable") {
                    expect(error).toMatchObject({
                      body: { message: "Offer unavailable", offerUnavailable: true },
                    });
                  }
                  const kitError = error as { status: number; location?: string };
                  return new Response(null, {
                    status: kitError.status,
                    headers: kitError.location ? { Location: kitError.location } : undefined,
                  });
                }
              },
            },
          ),
        "/deals",
      );

      expect(response.status).toBe(status);
      expect(response.headers.get("x-request-id")).toBe(ray);
      expect(response.headers.get("location")).toBe(status === 302 ? expected.deals[0].href : null);
      expect(execute).toHaveBeenCalledTimes(reads);
      expect(click).toHaveBeenCalledTimes(Number(outcome === "redirected"));
      expect(log).toHaveBeenCalledOnce();
      const line = log.mock.calls[0]![0];
      const record = JSON.parse(line);
      expect(record).toMatchObject({
        event: "http.request",
        route: "/deals",
        status,
        request_id: ray,
      });
      if (outcome) expect(record).toHaveProperty("sponsored_deal_outcome", outcome);
      else expect(record).not.toHaveProperty("sponsored_deal_outcome");
      for (const privateValue of [
        row.id,
        row.product_url,
        expected.deals[0].href,
        "bad-selector",
        "merchant-override.example",
        "untrusted-request-id",
        "fixture-cookie",
        lookupError.message,
      ])
        expect(line).not.toContain(privateValue);
    },
  );

  it.each([
    ["true", "true", "true", "/games"],
    ["true", "false", "true", "/deals?view=games"],
    ["true", "true", "false", "/games"],
    ["true", "false", "false", null],
    ["false", "true", "true", null],
  ])(
    "GET /games/:slug and /deals choose the browse link with games=%s index=%s deals=%s",
    async (games, index, deals, href) => {
      const [game] = catalogPayloads;
      const origin = "https://next.example.test";
      const flags = {
        IGDB_GAMES_ENABLED: games,
        GAMES_INDEX_ENABLED: index,
        DEALS_HUB_ENABLED: deals,
      };
      if (deals === "true") {
        useEnv(baseEnv({ ...flags, ADMIN_DB: { execute: async () => [] } }));
        const data = await loads.dealsLoad(guestArgs(`${origin}/deals`));
        expect(data.gamesBrowseHref).toBe(href);
      }
      if (games === "true") {
        const execute = vi.fn().mockResolvedValueOnce([game.row]).mockResolvedValue([]);
        useEnv(baseEnv({ ...flags, ADMIN_DB: { execute } }));
        const data = await loads.gameLoad({
          ...guestArgs(`${origin}${game.path}`),
          params: { slug: "example-game" },
        });
        expect(data.gamesBrowseHref).toBe(href);
      }
    },
  );

  it.each(["false"])(
    "GET /deals?view=games preserves pagination and canonical with the index %s",
    async (index) => {
      const origin = "https://next.example.test";
      const execute = vi.fn().mockResolvedValue(
        Array.from({ length: 101 }, (_, i) => ({
          slug: `game-${i}`,
          name: `Game ${i}`,
          poisonedMember: PROBE_USERNAME,
        })),
      );
      useEnv(
        baseEnv({
          IGDB_GAMES_ENABLED: "true",
          GAMES_INDEX_ENABLED: index,
          DEALS_HUB_ENABLED: "true",
          ADMIN_DB: { execute },
        }),
      );
      const data = await loads.dealsLoad(
        guestArgs(`${origin}/deals?view=games&page=2&ref=example`),
      );
      expect(data).toMatchObject({
        canonical: `${origin}/deals?view=games&page=2`,
        directory: { page: 2, hasNext: true },
      });
      expect(data.directory).toMatchObject({ games: expect.any(Array) });
      expect((data.directory as { games: unknown[] }).games).toHaveLength(100);
      assertNoMemberBytes(serializePayload(data), "/deals?view=games");
      await expect(
        loads.dealsLoad(guestArgs(`${origin}/deals?view=games&page=02`)),
      ).rejects.toMatchObject({ status: 404 });
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  const storeOrigin = "https://next.example.test";
  const storeOffer = catalogPayloads[1];

  it("permanently redirects the legacy games directory to the enabled index without reading the catalog", async () => {
    const execute = vi.fn();
    useEnv(
      baseEnv({
        IGDB_GAMES_ENABLED: "true",
        GAMES_INDEX_ENABLED: "true",
        DEALS_HUB_ENABLED: "true",
        ADMIN_DB: { execute },
      }),
    );
    for (const search of ["?view=games", "?view=games&page=2&ref=example"]) {
      await expect(
        loads.dealsLoad(guestArgs(`${storeOrigin}/deals${search}`)),
      ).rejects.toMatchObject({ status: 301, location: "/games" });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["GET", "off", "local_only", 0, 19.99, 12.5],
    ["GET", "ineligible", "local_only", 0, 19.99, 12.5],
    ["HEAD", "priced", "local_only", 0, 19.99, 12.5],
    ["GET", "priced", "upstream_success", 1, 12.49, 12.5],
    ["GET", "down", "upstream_fallback", 1, 19.99, 12.5],
    ["GET", "mixed", "upstream_fallback", 1, 12.49, 12.5],
    ["GET", "off", "local_only", 0, 19.99, 80_000],
    ["GET", "off", "local_only", 0, 19.99, -10],
  ] as const)(
    "GET /deals timings for a %s request with the %s fixture (%s, %i lookups, %f amount, %f local ms)",
    async (method, upstream, outcome, lookups, amount, localMs) => {
      const requestId = "0123456789abcdef-LHR";
      const auth = "fixture-header-authorization";
      const cookie = "fixture-header-cookie";
      const apiKey = "fixture-upstream-credential";
      const gdaUrl = "https://deals-lookup.example.test";
      const queryValue = "fixture-query-value";
      const queryKey = "fixture-query-key";
      const offer = {
        ...storeOffer.row,
        storeKey: "steam",
        network: "steam",
        name: "Steam",
        linkMethod: "none",
        productHosts: ["store.steampowered.com"],
        product_url: "https://store.steampowered.com/app/481516/",
        game: "Fixture Offer Name",
        slug: "fixture-offer-slug",
      };
      const second = { ...offer, product_url: "https://store.steampowered.com/app/234234/" };
      const url = new URL(`${storeOrigin}/deals?${queryKey}=${queryValue}`);
      const request = new Request(url, {
        method,
        headers: {
          "cf-ray": requestId,
          "x-request-id": "fixture-untrusted-request-id",
          authorization: `Bearer ${auth}`,
          cookie: `fixture=${cookie}`,
        },
      });
      let now = 100;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-29T12:15:00Z"));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const fetcher = vi.fn(async (requestUrl: string, init?: RequestInit) => {
        now = 100 + localMs + 76.25;
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
        if (upstream === "down") {
          return new Response(`failure at ${gdaUrl} for ${apiKey}`, { status: 503 });
        }
        const ids = (new URL(requestUrl).searchParams.get("ids") ?? "").split(",");
        return Response.json({
          store: "steam",
          region: "us",
          items: ids.map((productId) =>
            productId === "481516"
              ? {
                  store: "steam",
                  productId,
                  prices: [
                    {
                      region: "us",
                      status: "priced",
                      checkedAt: "2026-11-29T12:10:00Z",
                      price: { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 1249 },
                    },
                  ],
                }
              : { store: "steam", productId, prices: null, error: "not_tracked" },
          ),
        });
      });
      vi.stubGlobal("fetch", fetcher);
      const execute = vi.fn(async () => {
        now += localMs;
        if (upstream === "ineligible") return [storeOffer.row];
        return upstream === "mixed" ? [offer, second] : [offer];
      });
      useEnv(
        baseEnv({
          DEALS_HUB_ENABLED: "true",
          ADMIN_DB: { execute },
          GDA_ENABLED: upstream === "off" ? "false" : "true",
          GDA_API_URL: gdaUrl,
          GDA_API_KEY: apiKey,
        }),
      );
      const event = { ...guestArgs(url.href), url, request, route: { id: "/deals" } };
      const response = await loads.observeHttpRequest(
        request,
        undefined,
        () =>
          loads.dispatchHookRequest(event, {
            appUrl: storeOrigin,
            catalog: { deals: "true" },
            honoFetch: async () => {
              throw new Error("expected the Kit Deals loader");
            },
            resolve: async () => Response.json(await loads.dealsLoad(event)),
          }),
        event.route.id,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBe(requestId);
      expect(response.headers.has("deals_read")).toBe(false);
      const payload = await response.text();
      expect(payload).toContain(upstream === "ineligible" ? storeOffer.row.game : offer.game);
      expect(JSON.parse(payload)).toMatchObject({
        deals: upstream === "mixed" ? [{ amount }, { amount: 19.99 }] : [{ amount }],
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(lookups);
      expect(log).toHaveBeenCalledTimes(1);
      const line = log.mock.calls[0]?.[0];
      expect(JSON.parse(line)).toEqual({
        event: "http.request",
        request_id: response.headers.get("x-request-id"),
        route: "/deals",
        method,
        status: 200,
        duration_ms: Math.max(0, localMs + (lookups ? 76.25 : 0)),
        error_class: null,
        build_sha: null,
        release: null,
        colo: null,
        deals_read: {
          outcome,
          ...(localMs >= 0 ? { local_ms: Math.min(localMs, 60_000) } : {}),
          ...(lookups ? { upstream_ms: 76.25 } : {}),
        },
      });
      for (const needle of [
        "https://",
        queryKey,
        queryValue,
        "authorization",
        auth,
        "cookie",
        cookie,
        apiKey,
        "fixture-untrusted-request-id",
        offer.id,
        offer.game,
        offer.slug,
        offer.product_url,
        storeOffer.row.game,
        storeOffer.row.product_url,
      ]) {
        expect(line).not.toContain(needle);
      }
    },
  );

  it("GET /deals?price_max=0.29 renders the shared local budget with verified links and disclosure", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(storeOffer.row.observed_at));
    const execute = vi.fn(async (_query: SQL) => [
      { ...storeOffer.row, price_minor: 29, historical_low_cents: 29, is_historical_low: true },
    ]);
    const fetchGda = vi.fn();
    vi.stubGlobal("fetch", fetchGda);
    useEnv(
      baseEnv({
        DEALS_HUB_ENABLED: "true",
        GDA_ENABLED: "true",
        GDA_API_URL: "https://gda.example.test",
        GDA_API_KEY: "fixture",
        ADMIN_DB: { execute },
      }),
    );
    const setHeaders = vi.fn();
    const data = await loads.dealsLoad({
      ...guestArgs(`${storeOrigin}/deals?price_max=0.29`),
      setHeaders,
    });
    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toMatch(/d\.currency = 'USD' AND d\.price_minor <= \$\d+[\s\S]+LIMIT 100/);
    expect(params).toContain(29);
    expect(fetchGda).not.toHaveBeenCalled();
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    expect(data).toMatchObject({
      canonical: `${storeOrigin}/deals`,
      budget: { value: "0.29", invalid: false },
      jsonLd: null,
      hasAffiliateLinks: true,
      deals: [
        expect.objectContaining({
          href: storeOffer.expected.deals[0].href,
          price: "USD\u00a00.29",
        }),
      ],
    });

    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const renderer = await createKitSsrRenderer("web/src/routes/deals/+page.svelte");
    try {
      const html = renderer.renderPage(data);
      expect(html).toMatch(/<form[^>]+method="get"[^>]+action="\/deals"/);
      expect(html).toMatch(/name="price_max"[^>]+value="0.29"/);
      expect(html).toContain(`href="/deals?out=${storeOffer.row.id}&amp;source=hub"`);
      expect(html).toContain('rel="sponsored nofollow noreferrer noopener"');
      expect(html).toContain("We may earn a commission");
      expect(html).toContain("Verify the current price at the store.");
    } finally {
      renderer.cleanup();
    }
  });

  it.each(["-1", "1e2", "0.001", "1000.01", "0%0A", "0&price_max=1"])(
    "GET /deals?price_max=%s refuses malformed or repeated budgets before reading offers",
    async (budget) => {
      const execute = vi.fn();
      useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
      const data = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price_max=${budget}`));
      expect(data).toMatchObject({ budget: { value: "", invalid: true }, deals: [], jsonLd: null });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("GET /deals combines Free only with a USD ceiling and preserves it when editing the budget", async () => {
    const execute = vi.fn(async (_query: SQL) => []);
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const data = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price=free&price_max=0.29`));
    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toMatch(/d\.price_minor = 0 AND d\.currency = 'USD' AND d\.price_minor <= \$\d+/);
    expect(params).toContain(29);
    expect(data).toMatchObject({ freeOnly: true, budget: { value: "0.29", invalid: false } });

    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const renderer = await createKitSsrRenderer("web/src/routes/deals/+page.svelte");
    try {
      const html = renderer.renderPage(data);
      expect(html).toContain('<input type="hidden" name="price" value="free"');
      expect(html).toMatch(/href="\/deals\?price=free"[^>]*>Clear maximum price/);
    } finally {
      renderer.cleanup();
    }
  });

  it.each([
    ["", "", undefined],
    ["0", "0.00", 0],
    ["4.9", "4.90", 490],
    ["1000.00", "1000.00", 100000],
  ])(
    "GET /deals?price_max=%s binds the expected cents when the ceiling is active",
    async (budget, value, cents) => {
      const execute = vi.fn(async (_query: SQL) => []);
      useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
      const data = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price_max=${budget}`));
      const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
      expect(data).toMatchObject({ budget: { value, invalid: false }, deals: [] });
      if (cents === undefined) expect(text).not.toContain("d.price_minor <=");
      else expect(params).toContain(cents);
    },
  );

  it("GET /deals?store=humble scopes the hub to one store with its own canonical", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(storeOffer.row.observed_at));
    const execute = vi.fn(async (_query: SQL) => [
      { ...storeOffer.row, poisonedMember: PROBE_USERNAME },
    ]);
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const data = await loads.dealsLoad(
      guestArgs(`${storeOrigin}/deals?store=humble&price_max=0&ref=example`),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(data).toHaveProperty("budget", null);
    expect(text).not.toContain("d.price_minor <=");
    const [, slot] = text.match(/s\.store_key = \$(\d+)/) ?? [];
    expect(params[Number(slot) - 1]).toBe("humble-bundle");
    expect(text).toContain("AND (d.is_discounted OR d.price_minor = 0)");
    expect(text).toMatch(/ORDER BY g\.name, d\.id\s+LIMIT 100$/);
    expect(data).toMatchObject({
      store: "Humble Bundle",
      canonical: `${storeOrigin}/deals?store=humble`,
      deals: storeOffer.expected.deals,
    });
    const {
      "@graph": [breadcrumb, collection],
    } = JSON.parse((data as { jsonLd: string }).jsonLd);
    expect(breadcrumb.itemListElement.map(({ name }: { name: string }) => name)).toEqual([
      "Home",
      "Game deals",
      "Humble Bundle game deals",
    ]);
    expect(collection).toMatchObject({ name: "Humble Bundle game deals" });
    assertNoMemberBytes(serializePayload(data), "/deals?store=humble");
  });

  it("GET /deals?store=humble&price=free keeps disclosure and stays out of the index", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(storeOffer.row.observed_at));
    const execute = vi.fn(async () => [{ ...storeOffer.row, price_minor: 0 }]);
    const setHeaders = vi.fn();
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const data = await loads.dealsLoad({
      ...guestArgs(`${storeOrigin}/deals?store=humble&price=free`),
      setHeaders,
    });
    expect(data).toMatchObject({
      storeSlug: "humble",
      freeOnly: true,
      canonical: `${storeOrigin}/deals?store=humble`,
      deals: [expect.objectContaining({ amount: 0, sponsored: true })],
      hasAffiliateLinks: true,
      jsonLd: null,
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
  });

  it("GET /deals?price=low lists only recorded-low offers, noindexed with the unfiltered canonical", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(storeOffer.row.observed_at));
    const low = { ...storeOffer.row, is_historical_low: true, historical_low_cents: 1999 };
    const other = { ...storeOffer.row, id: "d1f0c0de-0000-4000-8000-000000000002" };
    const execute = vi.fn(async (_query: SQL) => [low, other]);
    const setHeaders = vi.fn();
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const data = await loads.dealsLoad({
      ...guestArgs(`${storeOrigin}/deals?store=humble&price=low`),
      setHeaders,
    });
    expect(data).toMatchObject({
      storeSlug: "humble",
      freeOnly: false,
      lowOnly: true,
      canonical: `${storeOrigin}/deals?store=humble`,
      deals: [expect.objectContaining({ id: low.id, isHistoricalLow: true, sponsored: true })],
      hasAffiliateLinks: true,
      jsonLd: null,
    });
    expect((data as { deals: unknown[] }).deals).toHaveLength(1);
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    const { sql: text } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toContain("AND (d.is_discounted OR d.price_minor = 0)");
  });

  it.each(["price=low&price=low", "price=low&price=free", "price=cheap", "price="])(
    "GET /deals?%s falls back to all prices",
    async (search) => {
      const low = { ...storeOffer.row, is_historical_low: true };
      const execute = vi.fn(async () => [low, storeOffer.row]);
      const setHeaders = vi.fn();
      useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
      const data = await loads.dealsLoad({
        ...guestArgs(`${storeOrigin}/deals?${search}`),
        setHeaders,
      });
      expect(data).toMatchObject({ freeOnly: false, lowOnly: false, jsonLd: expect.any(String) });
      expect(setHeaders).not.toHaveBeenCalled();
    },
  );

  it("GET /deals?price=low with no recorded-low offers is empty", async () => {
    useEnv(
      baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute: async () => [storeOffer.row] } }),
    );
    const data = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price=low`));
    expect(data).toMatchObject({ lowOnly: true, deals: [], hasAffiliateLinks: false });
  });

  it("GET /deals?price=free drops a Steam offer repriced above zero", async () => {
    const row = {
      ...storeOffer.row,
      name: "Steam",
      network: "steam",
      storeKey: "steam",
      linkMethod: "none",
      affiliateTag: null,
      productHosts: ["store.steampowered.com"],
      product_url: "https://store.steampowered.com/app/620",
      price_minor: 0,
    };
    const checkedAt = "2026-11-29T12:05:00.000Z";
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkedAt));
    const fetcher = vi.fn(async () =>
      Response.json({
        store: "steam",
        region: "us",
        items: [
          {
            store: "steam",
            productId: "620",
            prices: [
              {
                region: "us",
                status: "priced",
                checkedAt,
                price: { currency: "USD", exponent: 2, initialMinor: 999, finalMinor: 499 },
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    useEnv(
      baseEnv({
        DEALS_HUB_ENABLED: "true",
        ADMIN_DB: { execute: async () => [row] },
        GDA_ENABLED: "true",
        GDA_API_URL: "https://gda.example.test",
        GDA_API_KEY: "test-key",
      }),
    );

    const data = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price=free`));
    expect(data).toMatchObject({ freeOnly: true, deals: [], canonical: `${storeOrigin}/deals` });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      "https://gda.example.test/v1/prices/steam?ids=620&region=us",
      expect.any(Object),
    );

    const all = await loads.dealsLoad(guestArgs(`${storeOrigin}/deals?price=free&price=free`));
    expect(all).toMatchObject({
      freeOnly: false,
      deals: [expect.objectContaining({ amount: 4.99 })],
    });
  });

  it.each([
    "store=unknown",
    "store=humble&store=steam",
    "store=2game",
    "store=constructor",
    "store=",
    "store=unknown&view=games",
    "store=humble&view=games",
    `out=${storeOffer.row.id}&source=hub&store=humble`,
    `out=${storeOffer.row.id}&source=hub&store=humble&store=humble`,
  ])("GET /deals?%s is not found without reading the catalog", async (search) => {
    const execute = vi.fn(async () => [storeOffer.row]);
    useEnv(
      baseEnv({ DEALS_HUB_ENABLED: "true", IGDB_GAMES_ENABLED: "true", ADMIN_DB: { execute } }),
    );
    await expect(
      loads.dealsLoad(guestArgs(`${storeOrigin}/deals?${search}`)),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("GET /deals?store=steam with no current deals stays out of the index", async () => {
    const setHeaders = vi.fn();
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute: async () => [] } }));
    const data = await loads.dealsLoad({
      ...guestArgs(`${storeOrigin}/deals?store=steam`),
      setHeaders,
    });
    expect(data).toMatchObject({ store: "Steam", deals: [] });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
  });
});

describe("Kit Deals Markdown anonymous payload", () => {
  const origin = "https://next.example.test";
  const { row } = catalogPayloads[1];
  const markdown = (method: string, search = "", headers?: HeadersInit) =>
    loads.dealsMarkdown({
      request: new Request(`${origin}/deals.md${search}`, { method, headers }),
      locals: {},
    });

  it("mirrors public hub offers with disclosure, canonical, staging noindex and a bodyless HEAD", async () => {
    const session = { id: PROBE_SNOWFLAKE, username: PROBE_USERNAME, token: PROBE_SESSION };
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(row.observed_at));
    const offered = { ...row, game: "Example\n\\[Game] `edition`", session };
    const refused = {
      ...row,
      game: "Refused offer",
      product_url: "https://unverified.example/item",
    };
    const execute = vi.fn(async (_query: SQL) => [offered, refused]);
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const page = await loads.dealsLoad(guestArgs(`${origin}/deals`));
    const get = await markdown("GET", "?out=ignored&store=steam");
    const head = await markdown("HEAD");
    const statements = execute.mock.calls.map(([sql]) => new PgDialect().sqlToQuery(sql));
    expect(statements).toEqual([statements[0], statements[0], statements[0]]);
    expect(page.deals).toMatchObject([{ game: offered.game, price: "USD\u00a019.99" }]);
    expect(page.deals).toHaveLength(1);
    expect(head.status).toBe(get.status);
    expect(get.status).toBe(200);
    expect([...head.headers]).toEqual([...get.headers]);
    expect(get.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(get.headers.get("cache-control")).toBe("no-store");
    expect(get.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(get.headers.get("link")).toBe(`<${origin}/deals>; rel="canonical"`);
    expect(await head.text()).toBe("");
    const body = await get.text();
    expect(body).toContain(`Canonical page: ${origin}/deals`);
    const escapedTitle = String.raw`Example \\\[Game\]` + " \\`edition\\`";
    const offer = `${escapedTitle} · [Humble Bundle](<${origin}/deals?out=${row.id}&source=hub>) (affiliate link) · USD\u00a019.99`;
    expect(body).toContain(offer);
    expect(body.indexOf("Disclosure: Together We Own")).toBeGreaterThan(-1);
    expect(body.indexOf("Disclosure: Together We Own")).toBeLessThan(body.indexOf(offer));
    expect(body).toContain("[Game data by IGDB.com](https://www.igdb.com)");
    expect(body).not.toContain(refused.game);
    expect(body).not.toContain(row.affiliateTag);
    assertNoMemberBytes(body, "/deals.md");
    const etag = get.headers.get("etag");
    expect(etag).toBeTruthy();
    for (const method of ["GET", "HEAD"]) {
      const unchanged = await markdown(method, "", { "if-none-match": etag ?? "" });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("link")).toBe(get.headers.get("link"));
      expect(unchanged.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(await unchanged.text()).toBe("");
    }
  });

  it("refuses a disabled hub before reading and renders an empty enabled hub", async () => {
    const execute = vi.fn(async () => []);
    useEnv(baseEnv({ ADMIN_DB: { execute } }));
    expect((await markdown("GET")).status).toBe(404);
    expect(execute).not.toHaveBeenCalled();
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const response = await markdown("GET");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("There are no verified deals available right now.");
  });

  const steam = (id: string, game: string) => ({
    ...row,
    game,
    name: "Steam",
    storeKey: "steam",
    network: "steam",
    linkMethod: "none",
    product_url: `https://store.steampowered.com/app/${id}/`,
    productHosts: ["store.steampowered.com"],
  });
  const steamQuote = (productId: string, checkedAt: string, finalMinor: number) =>
    Response.json({
      store: "steam",
      region: "us",
      items: [
        {
          store: "steam",
          productId,
          prices: [
            {
              region: "us",
              status: "priced",
              checkedAt,
              price: { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor },
            },
          ],
        },
      ],
    });
  const gdaEnv = {
    GDA_ENABLED: "true",
    GDA_API_URL: "https://gda.example.test",
    GDA_API_KEY: "fixture",
  };
  const fixtureClock = () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return (at: string) => {
      now = Date.parse(at);
    };
  };
  const renderAt = async (setClock: (at: string) => void, at: string) => {
    setClock(at);
    const page = await loads.dealsLoad(guestArgs(`${origin}/deals`));
    setClock(at);
    const body = await (await markdown("GET")).text();
    expect(body).toBe(dealsMarkdown(origin, page.deals as Parameters<typeof dealsMarkdown>[1]));
    return { page, body };
  };

  it.each([
    ["the flag-off local read", {}, undefined],
    ["an upstream failure fallback", gdaEnv, 503],
  ])("serves a local offer through %s only until its own validUntil", async (_, flags, status) => {
    const setClock = fixtureClock();
    const offer = steam("1", "Local Offer");
    let failsAt: string | undefined;
    const fetcher = vi.fn(async () => {
      if (failsAt) setClock(failsAt);
      return new Response(null, { status });
    });
    vi.stubGlobal("fetch", fetcher);
    useEnv(
      baseEnv({ DEALS_HUB_ENABLED: "true", ...flags, ADMIN_DB: { execute: async () => [offer] } }),
    );
    const live = await renderAt(setClock, "2026-11-29T12:29:59.999Z");
    expect(live.page.deals).toEqual([expect.objectContaining({ game: "Local Offer" })]);
    expect(live.body).toContain("Local Offer");
    failsAt = offer.valid_until;
    const ended = await renderAt(setClock, status ? "2026-11-29T12:29:59.999Z" : offer.valid_until);
    expect(ended.page.deals).toEqual([]);
    expect(ended.body).toContain("There are no verified deals available right now.");
    expect(fetcher).toHaveBeenCalledTimes(status ? 4 : 0);
  });

  it("drops a merchant-view offer that expires during the catalog read", async () => {
    const setClock = fixtureClock();
    const expiring = { ...row, game: "Expiring Offer" };
    const later = {
      ...row,
      id: "5d0e7c55-3f4b-4a43-9d1e-2b6f0a7c8e11",
      game: "Later Offer",
      valid_until: "2026-11-29T13:00:00.000Z",
    };
    let readEndsAt: string | undefined;
    const execute = async () => {
      if (readEndsAt) setClock(readEndsAt);
      return [expiring, later];
    };
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute } }));
    const merchant = async () => {
      setClock("2026-11-29T12:29:59.999Z");
      const { deals } = await loads.dealsLoad(guestArgs(`${origin}/deals?store=humble`));
      return (deals as { game: string }[]).map(({ game }) => game);
    };
    expect(await merchant()).toEqual(["Expiring Offer", "Later Offer"]);
    readEndsAt = expiring.valid_until;
    expect(await merchant()).toEqual(["Later Offer"]);
  });

  it("drops an independent merchant offer that expires during a delayed GDA success", async () => {
    const setClock = fixtureClock();
    const merchantOffer = { ...row, game: "Merchant Offer" };
    const refreshed = { ...steam("1", "Refreshed Game"), valid_until: "2026-11-29T13:00:00.000Z" };
    vi.stubGlobal("fetch", async () => {
      setClock(merchantOffer.valid_until);
      return steamQuote("1", "2026-11-29T12:15:00.000Z", 1249);
    });
    const execute = async () => [refreshed, merchantOffer];
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ...gdaEnv, ADMIN_DB: { execute } }));
    const { page, body } = await renderAt(setClock, "2026-11-29T12:20:00.000Z");
    const served = [expect.objectContaining({ game: "Refreshed Game", price: "USD\u00a012.49" })];
    expect(page.deals).toEqual(served);
    expect(body).toContain("Refreshed Game");
    expect(body).not.toContain("Merchant Offer");
  });

  it("uses the hub's refreshed Steam price and drops ended sales from Markdown", async () => {
    const checkedAt = "2026-11-29T12:15:00.000Z";
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-29T12:16:00.000Z"));
    const fetcher = vi.fn(async () =>
      Response.json({
        store: "steam",
        region: "us",
        items: ["1", "2"].map((productId) => ({
          store: "steam",
          productId,
          prices: [
            {
              region: "us",
              status: "priced",
              checkedAt,
              price: {
                currency: "USD",
                exponent: 2,
                initialMinor: 2499,
                finalMinor: productId === "1" ? 1249 : 2499,
              },
            },
          ],
        })),
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    useEnv(
      baseEnv({
        DEALS_HUB_ENABLED: "true",
        GDA_ENABLED: "true",
        GDA_API_URL: "https://gda.example.test",
        GDA_API_KEY: "fixture",
        ADMIN_DB: {
          execute: async () => [steam("1", "Discounted Game"), steam("2", "Ended Sale")],
        },
      }),
    );
    const hub = await loads.dealsLoad(guestArgs(`${origin}/deals`));
    expect(hub.deals).toEqual([
      expect.objectContaining({ game: "Discounted Game", price: "USD\u00a012.49" }),
    ]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      "https://gda.example.test/v1/prices/steam?ids=1,2&region=us",
      expect.any(Object),
    );
    const get = await markdown("GET");
    const body = await get.text();
    expect(body).toMatch(/Discounted Game.+store\.steampowered\.com\/app\/1\/.+USD\s12\.49/);
    expect(body).toContain(checkedAt);
    expect(body).not.toContain("Ended Sale");
    expect((await markdown("HEAD")).headers.get("etag")).toBe(get.headers.get("etag"));
  });
});

describe("Kit catalog anonymous payloads", () => {
  it.each([
    [
      "/games/example-game",
      "/games/:slug",
      "Example Game",
      { slug: "example-game", game: "upstream", deals: {} },
    ],
    ["/deals", "/deals", "12.49", { slug: null, game: null, deals: { finalMinor: 1 } }],
    ["/deals.md", "/deals.md", "19.99", { slug: null, game: null, deals: { upstream: 1 } }],
  ])(
    "GET %s records one safe GDA event using the response's support reference",
    async (path, route, served, outcome) => {
      const [game, deal] = catalogPayloads;
      const offer = {
        ...deal.row,
        name: "Steam",
        storeKey: "steam",
        network: "steam",
        linkMethod: "none",
        product_url: "https://store.steampowered.com/app/620/",
        productHosts: ["store.steampowered.com"],
      };
      const checkedAt = "2026-11-29T12:15:00.000Z";
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkedAt));
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const fetcher = vi.fn(async () =>
        route === "/deals"
          ? Response.json({
              store: "steam",
              region: "us",
              items: [
                {
                  store: "steam",
                  productId: "620",
                  prices: [
                    {
                      region: "us",
                      checkedAt,
                      status: "priced",
                      price: { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 1249 },
                    },
                  ],
                },
              ],
            })
          : new Response("private provider error", { status: 503 }),
      );
      vi.stubGlobal("fetch", fetcher);
      const appUrl = "https://next.example.test";
      const url = new URL(`${path}?ref=private-query`, appUrl);
      const gameDetail = route === "/games/:slug";
      const ray = "0123456789abcdef-LHR";
      const request = async (enabled: string) => {
        useEnv(
          baseEnv({
            IGDB_GAMES_ENABLED: "true",
            DEALS_HUB_ENABLED: gameDetail ? "false" : "true",
            GDA_ENABLED: enabled,
            GDA_API_URL: "https://gda.example.test",
            GDA_API_KEY: "fixture-gda-key",
            ADMIN_DB: { execute: async () => [gameDetail ? game.row : offer] },
          }),
        );
        return dispatchHookRequest(
          {
            url,
            request: new Request(url, {
              headers: {
                "cf-ray": ray,
                "x-request-id": "fedcba9876543210-LHR",
                authorization: "Bearer fixture-request-header",
              },
            }),
            route: null,
            locals: {},
          },
          {
            appUrl,
            catalog: { games: "true", deals: "true" },
            honoFetch: async () => {
              throw new Error("Expected the Kit route");
            },
            resolve: async ({ request, locals }) => {
              const args = {
                ...guestArgs(url.href),
                request,
                locals: locals as AnyLoadArgs["locals"],
              };
              if (route === "/deals.md") return loads.dealsMarkdown(args);
              return Response.json(
                gameDetail
                  ? await loads.gameLoad({ ...args, params: { slug: "example-game" } })
                  : await loads.dealsLoad(args),
              );
            },
          },
        );
      };

      const enabled = await request("true");
      expect(enabled.status).toBe(200);
      expect(await enabled.text()).toContain(served);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(enabled.headers.get("x-request-id")).toBe(ray);
      expect(info.mock.calls).toEqual([
        [
          {
            event: "gda_read",
            route,
            request_id: enabled.headers.get("x-request-id"),
            ...outcome,
          },
        ],
      ]);

      info.mockClear();
      fetcher.mockClear();
      const disabled = await request("false");
      expect(disabled.status).toBe(200);
      expect(await disabled.text()).toContain(gameDetail ? "Example Game" : "19.99");
      expect(fetcher).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    },
  );
});

describe("Kit deals filter endpoint contracts", () => {
  const origin = "https://next.example.test";

  it("refuses /deals/filter when DEALS_HUB_ENABLED is off or params are unsupported", async () => {
    useEnv(baseEnv({ DEALS_HUB_ENABLED: "false", ADMIN_DB: { execute: async () => [] } }));
    const offUrl = new URL(`${origin}/deals/filter?bundle=1`);
    const offRes = await loads.dealsFilter({
      request: new Request(offUrl),
      url: offUrl,
      locals: { requestId: "01MAA000000000000000000001" },
    });
    expect(offRes.status).toBe(404);

    useEnv(baseEnv({ DEALS_HUB_ENABLED: "true", ADMIN_DB: { execute: async () => [] } }));
    for (const bad of ["?store=bogus", "?store=steam&store=humble", "?out=1", "?view=games"]) {
      const badUrl = new URL(`${origin}/deals/filter${bad}`);
      const res = await loads.dealsFilter({
        request: new Request(badUrl),
        url: badUrl,
        locals: { requestId: "01MAA000000000000000000002" },
      });
      expect(res.status).toBe(404);
    }
  });

  it("serves noindex no-store JSON with zero member bytes and exact dealsLoad parity", async () => {
    const validUntil = new Date(Date.now() + 3_600_000).toISOString();
    const observedAt = new Date(Date.now() - 60_000).toISOString();
    const steamOffer = {
      id: "steam-deal-1",
      game: "Drift Vale",
      slug: "drift-vale",
      cover_url: null,
      name: "Steam",
      historical_low_cents: 999,
      is_historical_low: true,
      observed_at: observedAt,
      valid_until: validUntil,
      price_minor: 999,
      currency: "USD",
      product_url: "https://store.steampowered.com/app/550001/",
      affiliate_url: null,
      storeKey: "steam",
      network: "steam",
      enabled: true,
      affiliateTag: null,
      utmTemplate: null,
      linkMethod: "none",
      paramName: null,
      linkTemplate: null,
      productHosts: ["store.steampowered.com"],
      poisonedMember: PROBE_USERNAME,
    };
    const humbleOffer = {
      id: "humble-deal-1",
      game: "Kestrel Run",
      slug: "kestrel-run",
      cover_url: null,
      name: "Humble Bundle",
      historical_low_cents: 1499,
      is_historical_low: false,
      observed_at: observedAt,
      valid_until: validUntil,
      price_minor: 1499,
      currency: "USD",
      product_url: "https://www.humblebundle.com/store/kestrel-run",
      affiliate_url: null,
      storeKey: "humble-bundle",
      network: "humble",
      enabled: true,
      affiliateTag: "two",
      utmTemplate: null,
      linkMethod: "param",
      paramName: "partner",
      linkTemplate: null,
      productHosts: ["www.humblebundle.com"],
      poisonedMember: PROBE_EMAIL,
    };

    const execute = vi.fn(async () => [
      { ...humbleOffer, bucket: "sale", bucket_order: 1, store_rank: 1, hub_rank: 1 },
      { ...steamOffer, bucket: "sale", bucket_order: 1, store_rank: 1, hub_rank: 2 },
      { ...humbleOffer, bucket: "budget", bucket_order: 3, store_rank: 1, hub_rank: null },
      { ...steamOffer, bucket: "budget", bucket_order: 3, store_rank: 1, hub_rank: null },
    ]);

    useEnv(
      baseEnv({
        APP_URL: origin,
        DEALS_HUB_ENABLED: "true",
        IGDB_GAMES_ENABLED: "true",
        GDA_ENABLED: "false",
        ADMIN_DB: { execute },
      }),
    );

    const bundleUrl = new URL(`${origin}/deals/filter?bundle=1`);
    const bundleRes = await loads.dealsFilter({
      request: new Request(bundleUrl),
      url: bundleUrl,
      locals: { requestId: "01MAA000000000000000000003" },
    });
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("cache-control")).toBe("no-store");
    expect(bundleRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const bundleText = await bundleRes.text();
    assertNoMemberBytes(bundleText, "GET /deals/filter?bundle=1");
    const bundleBody = JSON.parse(bundleText) as {
      bundle: boolean;
      budgetComplete: boolean;
      sale: Array<{ id: string; storeKey: string; hubIncluded: boolean; gameHref: string }>;
      budget: Array<{ id: string; localPriceMinor: number }>;
    };
    expect(bundleBody.bundle).toBe(true);
    expect(bundleBody.budgetComplete).toBe(true);
    expect(bundleBody.sale.map((d) => [d.id, d.storeKey, d.hubIncluded])).toEqual([
      ["humble-deal-1", "humble-bundle", true],
      ["steam-deal-1", "steam", true],
    ]);
    expect(bundleBody.sale[1]?.gameHref).toBe("/games/drift-vale?offer=steam%3A550001&region=us");

    execute.mockResolvedValueOnce([humbleOffer, steamOffer] as never);
    const pageData = await loads.dealsLoad(guestArgs(`${origin}/deals`));
    execute.mockResolvedValueOnce([humbleOffer, steamOffer] as never);
    const targetedUrl = new URL(`${origin}/deals/filter`);
    const targetedRes = await loads.dealsFilter({
      request: new Request(targetedUrl),
      url: targetedUrl,
      locals: { requestId: "01MAA000000000000000000004" },
    });
    expect(targetedRes.status).toBe(200);
    const targetedText = await targetedRes.text();
    assertNoMemberBytes(targetedText, "GET /deals/filter");
    const targetedBody = JSON.parse(targetedText) as {
      deals: Array<{ id: string; price: string; game: string; store: string; validUntil: string }>;
    };
    const pageDeals = pageData.deals as Array<{
      id: string;
      price: string;
      game: string;
      store: string;
      validUntil: string;
    }>;
    expect(
      targetedBody.deals.map((d) => ({
        id: d.id,
        price: d.price,
        game: d.game,
        store: d.store,
        validUntil: d.validUntil,
      })),
    ).toEqual(
      pageDeals.map((d) => ({
        id: d.id,
        price: d.price,
        game: d.game,
        store: d.store,
        validUntil: d.validUntil,
      })),
    );
  });
});

describe("Kit games browse anonymous payloads", () => {
  const origin = "https://next.example.test";
  const card = { slug: "game-0", name: "Game 0", coverUrl: null, genres: [], platforms: [] };
  const row = { ...card, cover_url: null, release_date: null, poisonedMember: PROBE_USERNAME };
  const rows = Array.from({ length: 25 }, () => ({ ...row, community: { owned: 10 } }));
  const enable = (execute = vi.fn().mockResolvedValue(rows), steam = "true") =>
    useEnv(
      baseEnv({
        ...{ IGDB_GAMES_ENABLED: "true", GAMES_INDEX_ENABLED: "true" },
        ...{ STEAM_LINKING_ENABLED: steam, ADMIN_DB: { execute } },
      }),
    );

  it.each([
    [origin, "true", { owned: 10 }],
    [origin, "false", null],
    ["https://mirror.example.test", "true", null],
  ])("pages public cards from %s with Steam linking %s", async (from, steam, community) => {
    const setHeaders = vi.fn();
    enable(undefined, steam);
    const data = (await loads.gamesLoad({
      ...guestArgs(`${from}/games?sort=release&page=2&ref=x`),
      setHeaders,
    })) as { games: unknown[] };
    expect(data).toMatchObject({
      canonical: `${origin}/games?sort=release&page=2`,
      prevHref: "/games?sort=release",
      nextHref: "/games?sort=release&page=3",
    });
    expect(data.games).toHaveLength(24);
    expect(data.games[0]).toEqual({ ...card, releaseDate: null, community, priceUsdCents: null });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    expect(setHeaders.mock.calls.some(([h]) => "cache-control" in h)).toBe(community !== null);
    assertNoMemberBytes(serializePayload(data), "/games");
  });

  it("noindexes later default-sort pages and refuses noncanonical input before a read", async () => {
    const setHeaders = vi.fn();
    enable();
    await loads.gamesLoad({ ...guestArgs(`${origin}/games?page=2`), setHeaders });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    const execute = vi.fn();
    useEnv(baseEnv({ IGDB_GAMES_ENABLED: "true", ADMIN_DB: { execute } }));
    await expect(loads.gamesLoad(guestArgs(`${origin}/games`))).rejects.toMatchObject({
      status: 404,
    });
    enable(execute);
    for (const query of [
      "page=02",
      "page=0",
      "page=1000",
      "sort=price",
      "sort=most-played",
      "sort=top-sellers",
      "sort=most-wanted",
      "sort=name&sort=name",
      "page=1&page=2",
    ]) {
      const result = loads.gamesLoad(guestArgs(`${origin}/games?${query}`));
      await expect(result).rejects.toMatchObject({ status: 404 });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  const on = {
    IGDB_GAMES_ENABLED: "true",
    GAMES_INDEX_ENABLED: "true",
    GAMES_FILTERS_ENABLED: "true",
  };
  const filtersEnv = (execute: unknown, deals = true) =>
    baseEnv({ ...on, DEALS_HUB_ENABLED: String(deals), ADMIN_DB: { execute } });
  const gdaEnv = {
    GDA_ENABLED: "true",
    GDA_API_URL: "https://gda.example.test",
    GDA_API_KEY: "fixture",
  };

  it("filters by the union of selected subscription catalogs before pagination", async () => {
    const offer = { ...catalogPayloads[1].row, price_minor: 0 };
    const execute = vi
      .fn()
      .mockResolvedValueOnce(rows.map((game) => ({ ...game, card_offers: [offer] })))
      .mockResolvedValueOnce([]);
    const setHeaders = vi.fn();
    const fetcher = vi.fn(async (url: string) => {
      const ea = new URL(url).pathname === "/v1/subscriptions/ea-play/games";
      const membership = ea
        ? { service: "ea-play", plan: "ea-play", platform: "pc" }
        : { service: "ps-plus", plan: "extra", platform: "ps5" };
      const ids = ea ? ["1", "2"] : ["2", "3"];
      return Response.json({
        data: ids.map((igdb_id) => ({ ...membership, igdb_id, region: "US" })),
        next: null,
      });
    });
    vi.stubGlobal("fetch", fetcher);
    useEnv({ ...filtersEnv(execute), ...gdaEnv });
    const data = await loads.gamesLoad({
      ...guestArgs(
        `${origin}/games?subscription=ps-plus&platform=Linux&subscription=ea-play&subscription=ps-plus&page=2`,
      ),
      setHeaders,
    });
    const query = "platform=Linux&subscription=ea-play&subscription=ps-plus";
    expect(data).toMatchObject({
      games: expect.arrayContaining([expect.objectContaining({ priceUsdCents: 0 })]),
      canonical: `${origin}/games?${query}&page=2`,
      prevHref: `/games?${query}`,
      nextHref: `/games?${query}&page=3`,
      sorts: expect.arrayContaining([
        expect.objectContaining({ href: `/games?${query}&sort=name` }),
      ]),
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });
    const sql = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(sql.sql).toMatch(/AND game\.igdb_id = ANY\(\$\d+::int\[\]\)[\s\S]*LIMIT/);
    expect(sql.params.slice(-4)).toEqual(["Linux", [1, 2, 3], 25, 24]);

    const off = vi.fn().mockResolvedValue(rows);
    enable(off, "false");
    const without = await loads.gamesLoad(guestArgs(`${origin}/games?subscription=ea-play`));
    expect(without).toMatchObject({ canonical: `${origin}/games`, filters: null });
    expect(new PgDialect().sqlToQuery(off.mock.calls[0]![0]).sql).not.toContain(
      "game.igdb_id = ANY",
    );

    useEnv(filtersEnv(off, false));
    off.mockClear();
    await expect(
      loads.gamesLoad(guestArgs(`${origin}/games?subscription=constructor`)),
    ).rejects.toMatchObject({ status: 404 });
    expect(off).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an unavailable service from a verified empty selection", async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [], next: null }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    useEnv({ ...filtersEnv(execute), ...gdaEnv });
    const url = `${origin}/games?subscription=ea-play&platform=Linux&sort=name`;
    const load = () => loads.gamesLoad(guestArgs(url));
    expect(await load()).toMatchObject({ games: [], clearSubscriptionHref: null });
    useEnv({ ...filtersEnv(execute), ...gdaEnv, GDA_API_KEY: "rotated-fixture" });
    const unavailable = { games: [], clearSubscriptionHref: "/games?platform=Linux&sort=name" };
    expect(await load()).toMatchObject(unavailable);
    expect(await load()).toMatchObject(unavailable);
    useEnv(filtersEnv(execute));
    expect(await load()).toMatchObject(unavailable);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("renders release dates on shared filter URLs across UTC midnight", async () => {
    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const { renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
    try {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-05T23:59:59Z"));
      const fixtureRows = [
        { ...row, slug: "future", release_date: "2026-12-06" },
        { ...row, slug: "today", release_date: "2026-12-05" },
        { ...row, slug: "past", release_date: "2026-12-04" },
        { ...row, slug: "unknown" },
      ];
      const render = async (search: string, results: typeof fixtureRows) => {
        const execute = vi.fn().mockResolvedValueOnce(results).mockResolvedValueOnce([]);
        useEnv(filtersEnv(execute));
        const data = await loads.gamesLoad(guestArgs(`${origin}/games?${search}`));
        return elements(parse(renderPage(data)))
          .filter((el) => el.tagName === "article")
          .map((article) => {
            const nodes = elements(article);
            const time = nodes.find((el) => el.tagName === "time");
            return {
              href: attr(nodes.find((el) => el.tagName === "a")!, "href"),
              date: time && attr(time, "datetime"),
              label: time?.parentNode && textOf(time.parentNode),
            };
          });
      };
      const upcoming = { href: "/games/future", date: "2026-12-06", label: "Upcoming Dec 6, 2026" };
      for (const search of [
        "preset=upcoming",
        "when=upcoming&sort=name",
        "preorder=1&sort=soonest",
      ]) {
        expect(await render(search, fixtureRows.slice(0, 1))).toEqual([upcoming]);
      }
      const existing = [
        { href: "/games/today", date: "2026-12-05", label: "Released Dec 5, 2026" },
        { href: "/games/past", date: "2026-12-04", label: "Released Dec 4, 2026" },
        { href: "/games/unknown", date: undefined, label: undefined },
      ];
      expect(await render("genre=RPG", fixtureRows)).toEqual([upcoming, ...existing]);

      clock.mockReturnValue(Date.parse("2026-12-06T00:00:00Z"));
      expect(await render("genre=RPG", fixtureRows)).toEqual([
        { ...upcoming, label: "Released Dec 6, 2026" },
        ...existing,
      ]);
    } finally {
      cleanup();
    }
  });

  it.each(["results", "empty", "failure"] as const)(
    "adds one Games browse observation for %s without logging request or result data",
    async (outcome) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const ray = "0123456789abcdef-LHR";
      const url = new URL(`${origin}/games?q=private-search&platform=Nintendo+Switch`);
      const request = new Request(url, { headers: { "cf-ray": ray, cookie: PROBE_SESSION } });
      const failure = new Error(`query failed: ${url.href} ${PROBE_EMAIL}`);
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const execute = vi.fn(async () => {
        now = 12.5;
        if (outcome === "failure") throw failure;
        return outcome === "empty" ? [] : rows;
      });
      useEnv(filtersEnv(execute, false));

      const response = loads.observeHttpRequest(
        request,
        undefined,
        async () => {
          const page = await loads.gamesLoad({ ...guestArgs(url.href), request });
          now += 30;
          return Response.json(page);
        },
        "/games",
      );
      if (outcome === "failure") {
        await expect(response).rejects.toBe(failure);
      } else {
        expect(await (await response).json()).toHaveProperty(
          "games.length",
          outcome === "results" ? 24 : 0,
        );
      }
      expect(execute).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledTimes(1);
      const [line] = log.mock.calls[0]!;
      const record = JSON.parse(line);
      expect(record).toMatchObject({
        event: "http.request",
        request_id: ray,
        route: "/games",
        status: outcome === "failure" ? 500 : 200,
        duration_ms: outcome === "failure" ? 12.5 : 42.5,
      });
      expect(record.games_browse).toEqual({ duration_ms: 12.5, outcome });
      assertNoMemberBytes(line, "/games request log");
      for (const needle of ["private-search", "Nintendo", origin, "Game 0", "query failed"]) {
        expect(line).not.toContain(needle);
      }
    },
  );

  it("caps the Games browse duration and omits it when validation refuses the read", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const execute = vi.fn(async () => {
      now += 70_000;
      return rows;
    });
    enable(execute);
    const observe = (path: string) => {
      const url = new URL(path, origin);
      const request = new Request(url);
      return loads.observeHttpRequest(
        request,
        undefined,
        async () => Response.json(await loads.gamesLoad({ ...guestArgs(url.href), request })),
        "/games",
      );
    };

    expect((await observe("/games")).status).toBe(200);
    await expect(observe("/games?page=0")).rejects.toMatchObject({ status: 404 });
    expect(execute).toHaveBeenCalledTimes(1);
    const records = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      duration_ms: 70_000,
      games_browse: { duration_ms: 60_000, outcome: "results" },
    });
    expect(records[1]).not.toHaveProperty("games_browse");
  });

  it("reads and links verified card prices in one statement, with or without browse filters", async ({
    onTestFinished,
  }) => {
    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const { renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
    onTestFinished(cleanup);
    const browse = `${origin}/games?sort=release`;
    const offer = { ...catalogPayloads[1].row, price_minor: 0 };
    const pageRows = rows.map((game, i) => ({
      ...game,
      slug: `game-${i}`,
      card_offers: i === 0 || i === 24 ? [offer] : null,
    }));
    for (const [deals, filters] of [
      [true, true],
      [true, false],
      [false, true],
    ] as const) {
      const execute = vi.fn().mockResolvedValueOnce(pageRows);
      if (filters) execute.mockResolvedValueOnce([]);
      useEnv({ ...filtersEnv(execute, deals), GAMES_FILTERS_ENABLED: String(filters) });
      const data = (await loads.gamesLoad(guestArgs(browse))) as {
        games: { slug: string; priceUsdCents: number | null }[];
      };
      expect(data.games.map(({ priceUsdCents }) => priceUsdCents)).toEqual([
        deals ? 0 : null,
        ...Array(23).fill(null),
      ]);
      expect(execute).toHaveBeenCalledTimes(1 + Number(filters));
      const { sql } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
      expect(sql.includes("game_deals")).toBe(deals);
      expect(serializePayload(data)).not.toContain(offer.product_url);
      const links = elements(parse(renderPage(data))).filter(
        (node) => node.tagName === "a" && attr(node, "href")?.endsWith("#game-prices"),
      );
      expect(links.map((link) => attr(link, "href"))).toEqual(
        deals ? ["/games/game-0#game-prices"] : [],
      );
      if (deals) expect(textOf(links[0]!)).toContain("From USD\u00a00.00");
    }
    const execute = vi.fn().mockResolvedValue([]);
    useEnv(filtersEnv(execute));
    expect(await loads.gamesLoad(guestArgs(browse))).toMatchObject({ games: [] });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("links the lowest verified USD card price to the matching detail table", async ({
    onTestFinished,
  }) => {
    const { createKitSsrRenderer } = await import("./helpers/kit-ssr-render");
    const index = await createKitSsrRenderer("web/src/routes/games/+page.svelte");
    onTestFinished(index.cleanup);
    const detail = await createKitSsrRenderer("web/src/routes/games/[slug]/+page.svelte");
    onTestFinished(detail.cleanup);
    const [game, deal] = catalogPayloads;
    const offers = [
      deal.row,
      {
        ...deal.row,
        id: "c99c96fe-964e-47d9-946f-bc707eb3e2bb",
        name: "Steam",
        storeKey: "steam",
        network: "steam",
        linkMethod: "none",
        productHosts: ["store.steampowered.com"],
        product_url: "https://store.steampowered.com/app/620/",
        price_minor: 899,
      },
      { ...deal.row, product_url: "https://invalid.example/game", price_minor: 1 },
    ];
    const { slug, game: name } = deal.row;
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ ...row, slug, name, card_offers: offers }])
      .mockResolvedValueOnce([{ ...game.row, offers }])
      .mockResolvedValue([]);
    useEnv({ ...filtersEnv(execute), GAMES_FILTERS_ENABLED: "false" });
    const data = await loads.gamesLoad(guestArgs(`${origin}/games`));
    const link = elements(parse(index.renderPage(data))).find(
      (el) => el.tagName === "a" && textOf(el).startsWith("From "),
    );
    expect(textOf(link!)).toContain("From USD\u00a08.99");
    expect(attr(link!, "href")).toBe(`${game.path}#game-prices`);
    const page = await loads.gameLoad({ ...guestArgs(`${origin}${game.path}`), params: { slug } });
    const nodes = elements(parse(detail.renderPage(page)));
    expect(nodes.some((el) => attr(el, "id") === "game-prices")).toBe(true);
    const table = nodes.find(
      (el) => el.tagName === "table" && attr(el, "aria-labelledby") === "game-prices",
    );
    expect(textOf(table!)).toContain("USD\u00a019.99");
    expect(textOf(table!)).toContain("USD\u00a08.99");
    expect(textOf(table!)).not.toContain("USD\u00a00.01");
  });

  it.each([false, true])(
    "adds available previews only to the base index (upcoming fails: %s)",
    async (failUpcoming) => {
      const upcoming = { ...row, name: "Upcoming game", release_date: "2027-01-03" };
      const recent = { ...row, name: "Recent game", release_date: "2026-12-02" };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const execute = vi
        .fn()
        .mockResolvedValue([])
        .mockImplementationOnce(async () => {
          if (failUpcoming) throw new Error(PROBE_USERNAME);
          return [upcoming];
        })
        .mockResolvedValueOnce([recent])
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([]);
      useEnv(filtersEnv(execute, false));
      const data = await loads.gamesLoad(guestArgs(`${origin}/games`));
      expect(data).toMatchObject({
        discovery: {
          featured: null,
          best: [],
          lows: [],
          free: [],
          upcoming: failUpcoming
            ? []
            : [{ name: upcoming.name, releaseDate: upcoming.release_date, community: null }],
          recent: [{ name: recent.name, releaseDate: recent.release_date, community: null }],
        },
      });
      expect(warn.mock.calls).toEqual(
        failUpcoming ? [[{ event: "games_discovery_unavailable", section: "upcoming" }]] : [],
      );
      assertNoMemberBytes(serializePayload(data), "/games discovery");
      const results = await loads.gamesLoad(guestArgs(`${origin}/games?preset=upcoming`));
      expect(results).toMatchObject({ discovery: null });
    },
  );

  it("keeps published themes with other filters on sort and page links", async () => {
    const setHeaders = vi.fn();
    const execute = vi
      .fn()
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([{ theme: "Science fiction" }, { theme: "Fantasy" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rows)
      .mockResolvedValue([]);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    useEnv(filtersEnv(execute));
    const data = (await loads.gamesLoad({
      ...guestArgs(
        `${origin}/games?genre=RPG&genre=Indie&genre=RPG&preset=under-5&tag=Science+fiction&ref=x&ttb=20&age=12&page=2&platform=Xbox+Series+X%7CS`,
      ),
      setHeaders,
    })) as Record<string, unknown>;
    const query =
      "preset=under-5&platform=Xbox+Series+X%7CS&genre=Indie&genre=RPG&tag=Science+fiction&age=12&ttb=20";
    expect(data).toMatchObject({
      sort: "price",
      preset: "under-5",
      canonical: `${origin}/games?${query}&page=2`,
      prevHref: `/games?${query}`,
      nextHref: `/games?${query}&page=3`,
      filters: {
        theme: "Science fiction",
        themes: ["Fantasy", "Science fiction"],
        genre: "Indie",
        otherGenres: ["RPG"],
        playtime: { hours: "20" },
        age: "12",
        sort: "price",
      },
      sorts: expect.arrayContaining([
        { value: "name", label: "A–Z", href: `/games?${query}&sort=name`, current: false },
      ]),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    const firstPage = vi.fn();
    await loads.gamesLoad({ ...guestArgs(`${origin}/games?genre=RPG`), setHeaders: firstPage });
    expect(firstPage).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
  });

  it("keeps title search and filters on sort and page links, and noindexes the results", async () => {
    const execute = vi
      .fn<(statement: SQL) => Promise<unknown[]>>()
      .mockResolvedValueOnce(rows)
      .mockResolvedValue([]);
    const setHeaders = vi.fn();
    useEnv({ ...filtersEnv(execute), GAMES_COLLECTIONS_ENABLED: "true" });
    const query = "preset=under-5&q=PoRtAl&platform=Mac";
    const data = await loads.gamesLoad({
      ...guestArgs(`${origin}/games?${query}&sort=name&page=2`),
      setHeaders,
    });
    expect(data).toMatchObject({
      canonical: `${origin}/games?${query}&sort=name&page=2`,
      collection: null,
      games: expect.arrayContaining([expect.objectContaining({ slug: "game-0" })]),
      prevHref: `/games?${query}&sort=name`,
      nextHref: `/games?${query}&sort=name&page=3`,
      sorts: expect.arrayContaining([
        expect.objectContaining({ value: "release", href: `/games?${query}&sort=release` }),
      ]),
      titleSearch: {
        value: "PoRtAl",
        maxLength: 80,
        hidden: [
          ["preset", "under-5"],
          ["platform", "Mac"],
          ["sort", "name"],
        ],
        clearHref: "/games?preset=under-5&platform=Mac&sort=name",
      },
    });
    assertNoMemberBytes(serializePayload(data), "/games title search");
    expect(data.discovery).toBeFalsy();
    const statement = execute.mock.calls[0]?.[0];
    expect(statement && new PgDialect().sqlToQuery(statement).params).toContain("%PoRtAl%");
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });

    setHeaders.mockClear();
    const empty = await loads.gamesLoad({ ...guestArgs(`${origin}/games?q=missing`), setHeaders });
    expect(empty).toMatchObject({
      games: [],
      titleSearch: { value: "missing", clearHref: "/games" },
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
  });

  it("normalizes title whitespace, preserves blank-search canonicals and rejects invalid title input", async () => {
    const execute = vi.fn().mockResolvedValue([]);
    useEnv({ ...filtersEnv(execute), GAMES_COLLECTIONS_ENABLED: "true" });
    for (const [query, location] of [
      ["q=", "/games"],
      ["genre=Adventure&q=++", "/games?genre=Adventure"],
      ["q=+PoRtAl+", "/games?q=PoRtAl"],
    ]) {
      await expect(loads.gamesLoad(guestArgs(`${origin}/games?${query}`))).rejects.toMatchObject({
        status: 303,
        location,
      });
    }
    for (const query of ["q=&q=Portal", "q=Por%00tal", `q=${"a".repeat(81)}`]) {
      await expect(loads.gamesLoad(guestArgs(`${origin}/games?${query}`))).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(execute).not.toHaveBeenCalled();

    execute.mockResolvedValue(rows);
    for (const path of ["/games", "/games?genre=Adventure"]) {
      const setHeaders = vi.fn();
      const data = await loads.gamesLoad({ ...guestArgs(`${origin}${path}`), setHeaders });
      expect(data).toMatchObject({
        canonical: `${origin}${path}`,
        titleSearch: { value: "", clearHref: null },
      });
      expect(setHeaders).not.toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    }
  });

  it("keeps the edited platform selection on sort and page links and out of the index", async () => {
    useEnv(filtersEnv(vi.fn().mockResolvedValue(rows)));
    const setHeaders = vi.fn();
    const search = new URLSearchParams({ sort: "name", from: "2020" });
    for (const platform of mixedPlatforms) {
      if (platform !== "Dreamcast") search.append("platform", platform);
    }
    const data = await loads.gamesLoad({
      ...guestArgs(`${origin}/games?${search}`),
      setHeaders,
    });
    const href =
      "/games?from=2020&platform=Game+%26+Watch&platform=Nintendo+Switch&platform=Wii+U&platform=Xbox+Series+X%7CS";
    expect(data).toMatchObject({
      sort: "name",
      canonical: `${origin}${href}&sort=name`,
      prevHref: null,
      nextHref: `${href}&sort=name&page=2`,
      sorts: expect.arrayContaining([
        { value: "release", label: "Newest", href: `${href}&sort=release`, current: false },
      ]),
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
  });

  it("links each refinement's removal to page one of the remaining query on any result count", async () => {
    const search = "preset=under-5&price_max=20&platform=Linux&platform=Mac&sort=name";
    for (const [result, page] of [
      [rows, "&page=2"],
      [[], ""],
    ] as const) {
      useEnv(filtersEnv(vi.fn().mockResolvedValue(result)));
      const setHeaders = vi.fn();
      const data = await loads.gamesLoad({
        ...guestArgs(`${origin}/games?${search}${page}`),
        setHeaders,
      });
      expect(data).toMatchObject({
        canonical: `${origin}/games?${search}${page}`,
        filters: {
          removals: [
            {
              label: "Up to $20",
              href: "/games?preset=under-5&platform=Linux&platform=Mac&sort=name",
            },
            { label: "Linux", href: "/games?preset=under-5&price_max=20&platform=Mac&sort=name" },
            { label: "Mac", href: "/games?preset=under-5&price_max=20&platform=Linux&sort=name" },
          ],
        },
      });
      expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    }
  });

  it("keeps Steam Deck Verified on the canonical URL, sort and page links", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    useEnv({ ...filtersEnv(execute, false), GAME_EXTRAS_ENABLED: "true" });
    const setHeaders = vi.fn();
    const data = await loads.gamesLoad({
      ...guestArgs(`${origin}/games?page=2&ref=x&deck=verified&sort=name`),
      setHeaders,
    });
    const href = "/games?deck=verified";
    expect(data).toMatchObject({
      canonical: `${origin}${href}&sort=name&page=2`,
      prevHref: `${href}&sort=name`,
      nextHref: `${href}&sort=name&page=3`,
      filters: { deckVerified: true, active: true },
      sorts: expect.arrayContaining([
        { value: "release", label: "Newest", href: `${href}&sort=release`, current: false },
      ]),
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    const queries = execute.mock.calls.map(([statement]) => new PgDialect().sqlToQuery(statement));
    const deck = queries.filter(({ sql }) => sql.includes("game_steam_store_details"));
    expect(deck).toHaveLength(1);
    expect(deck[0]!.params).toContain("verified");
  });

  it("only accepts a single Verified value when Games Filters and Game Extras are on", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    useEnv({ ...filtersEnv(execute, false), GAME_EXTRAS_ENABLED: "true" });
    for (const search of [
      "deck=",
      "deck=playable",
      "deck=Verified",
      "deck=verified&deck=verified",
    ]) {
      await expect(loads.gamesLoad(guestArgs(`${origin}/games?${search}`))).rejects.toMatchObject({
        status: 404,
      });
    }
    useEnv(filtersEnv(execute, false));
    await expect(loads.gamesLoad(guestArgs(`${origin}/games?deck=verified`))).rejects.toMatchObject(
      {
        status: 404,
      },
    );
    expect(execute).not.toHaveBeenCalled();

    const plain = await loads.gamesLoad(guestArgs(`${origin}/games`));
    expect(plain).toMatchObject({ filters: { deckVerified: null } });
    useEnv({
      ...filtersEnv(execute, false),
      GAMES_FILTERS_ENABLED: "false",
      GAME_EXTRAS_ENABLED: "true",
    });
    const filtersOff = await loads.gamesLoad(guestArgs(`${origin}/games?deck=verified`));
    expect(filtersOff).toMatchObject({ canonical: `${origin}/games`, filters: null });
    for (const [statement] of execute.mock.calls) {
      expect(new PgDialect().sqlToQuery(statement).sql).not.toContain("game_steam_store_details");
    }
  });

  it("refuses invalid filters, and price filters without deals, before a read", async () => {
    const execute = vi.fn();
    const invalid = [
      "preset=bogus|preset=new&preset=new|critic=101|critic=0|critic=85.5|critic=85&critic=|age=13|age=&age=12|genre=%20x",
      "ttb=0|ttb=501|ttb=1.5|ttb=0x10|ttb=5&ttb=10|ttb=&ttb=10",
      "price_min=1.005|price_min=0x10|price_min=+|page=2&page=|from=x&to=2020|tag=a&tag=b&tag=c&tag=d&tag=e&tag=f&tag=g&tag=h&tag=i",
      "price_max=4.9900000000000000001|price_max=1000.01|price_max=-0.01|price_max=5e999|price_max=5e-999|price_max=5&price_max=4.99",
      "review_min=-1|review_min=101|review_min=79.5|review_min=0x50|review_min=80&review_min=80|review_min=&review_min=80",
    ];
    const cases = [
      ...["preset=free", "sort=price", "low=1", "price_max=4.99"].map(
        (query) => [query, false] as const,
      ),
      ...invalid
        .join("|")
        .split("|")
        .map((query) => [query, true] as const),
    ];
    for (const [query, deals] of cases) {
      useEnv(filtersEnv(execute, deals));
      await expect(loads.gamesLoad(guestArgs(`${origin}/games?${query}`))).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["4.99", 499],
    ["9.99", 999],
    ["5", 500],
    ["10", 1000],
  ])("keeps a $%s ceiling through sort and pagination", async (price, cents) => {
    const execute = vi.fn().mockResolvedValue(rows);
    useEnv(filtersEnv(execute));
    const query = `price_max=${price}&platform=Mac`;
    const listing = (await loads.gamesLoad(guestArgs(`${origin}/games?${query}`))) as {
      sorts: { value: string; href: string }[];
    };
    const sorted = `/games?${query}&sort=name`;
    expect(listing.sorts).toContainEqual({
      value: "name",
      label: "A–Z",
      href: sorted,
      current: false,
    });
    const sortedListing = (await loads.gamesLoad(guestArgs(`${origin}${sorted}`))) as {
      nextHref: string;
    };
    expect(sortedListing.nextHref).toBe(`${sorted}&page=2`);
    const next = await loads.gamesLoad(guestArgs(`${origin}${sortedListing.nextHref}`));
    expect(next).toMatchObject({
      page: 2,
      sort: "name",
      prevHref: sorted,
      filters: { priceMax: price },
    });
    const dialect = new PgDialect();
    const browseQueries = execute.mock.calls
      .map(([statement]) => dialect.sqlToQuery(statement))
      .filter(({ sql }) => /\bFROM games game\b/.test(sql));
    expect(browseQueries).toHaveLength(3);
    for (const { params } of browseQueries) {
      expect(params).toContain(cents);
    }
  });

  describe("collection landing pages", () => {
    const collectionsEnv = (execute: unknown, deals = true, collections = "true") =>
      baseEnv({
        ...on,
        GAMES_COLLECTIONS_ENABLED: collections,
        DEALS_HUB_ENABLED: String(deals),
        ADMIN_DB: { execute },
      });
    const load = async (query: string) => {
      const setHeaders = vi.fn();
      const data = (await loads.gamesLoad({
        ...guestArgs(`${origin}/games?${query}`),
        setHeaders,
      })) as Record<string, unknown> & { games: Record<string, unknown>[] };
      const noindex = setHeaders.mock.calls.some(([h]) => "X-Robots-Tag" in h);
      return { data, noindex };
    };

    it("indexes a bare collection's first page with its own title and JSON-LD", async () => {
      useEnv(collectionsEnv(vi.fn().mockResolvedValue(rows)));
      const { data, noindex } = await load("preset=under-5");
      expect(noindex).toBe(false);
      expect(data).toMatchObject({
        canonical: `${origin}/games?preset=under-5`,
        collection: { title: "Games under $5", description: expect.stringContaining("under $5") },
      });
      const jsonLd = JSON.parse((data["collection"] as { jsonLd: string }).jsonLd);
      const [crumbs, page] = jsonLd["@graph"];
      expect(crumbs.itemListElement.map((c: { name: string }) => c.name)).toEqual([
        "Home",
        "Games",
        "Games under $5",
      ]);
      expect(page).toMatchObject({
        "@type": "CollectionPage",
        url: `${origin}/games?preset=under-5`,
      });
      expect(page.mainEntity.itemListElement).toHaveLength(24);
      expect(page.mainEntity.itemListElement[0]).toMatchObject({
        position: 1,
        item: { "@type": "VideoGame", "@id": `${origin}/games/game-0#game`, name: "Game 0" },
      });
      assertNoMemberBytes(serializePayload(data), "/games?preset=under-5");
    });

    it("keeps filtered, sorted, later and empty collection pages out of the index", async () => {
      useEnv(collectionsEnv(vi.fn().mockResolvedValue(rows)));
      for (const query of [
        "preset=acclaimed&page=1",
        "preset=acclaimed&sort=critic",
        "preset=acclaimed&utm_source=search",
        "preset=acclaimed&sort=name",
        "preset=acclaimed&page=2",
        "preset=acclaimed&genre=RPG",
        "preset=acclaimed&ttb=20",
        "ttb=20",
        "preset=acclaimed&critic=85",
        "preset=acclaimed&critic=90",
        "critic=85",
        "preset=popular",
        "genre=RPG",
      ]) {
        const { data, noindex } = await load(query);
        expect([query, noindex, data["collection"]]).toEqual([query, true, null]);
      }
      useEnv(collectionsEnv(vi.fn().mockResolvedValue([])));
      const empty = await load("preset=new");
      expect([empty.noindex, empty.data["collection"]]).toEqual([true, null]);
    });

    it("stays noindexed with the flag off and drops price collections without deals", async () => {
      useEnv(collectionsEnv(vi.fn().mockResolvedValue(rows), true, "false"));
      const off = await load("preset=acclaimed");
      expect([off.noindex, off.data["collection"]]).toEqual([true, null]);
      useEnv(collectionsEnv(vi.fn().mockResolvedValue(rows), false));
      const acclaimed = await load("preset=acclaimed");
      expect(acclaimed.noindex).toBe(false);
      expect(acclaimed.data).toMatchObject({
        canonical: `${origin}/games?preset=acclaimed`,
        filters: { critic: "85" },
      });
      await expect(load("preset=free")).rejects.toMatchObject({ status: 404 });
    });

    it("indexes a bare allowlisted genre page in its one canonical encoding", async () => {
      const execute = vi.fn().mockResolvedValue(rows);
      useEnv(collectionsEnv(execute));
      const rpg = await load("genre=Role-playing+%28RPG%29");
      expect(rpg.noindex).toBe(false);
      expect(rpg.data).toMatchObject({
        canonical: `${origin}/games?genre=Role-playing+%28RPG%29`,
        collection: {
          title: "Role-playing games",
          description: expect.stringMatching(/^Role-playing games in the Together We Own catalog/),
        },
      });
      const [, page] = JSON.parse((rpg.data["collection"] as { jsonLd: string }).jsonLd)["@graph"];
      expect(page).toMatchObject({ name: "Role-playing games" });
      expect(new PgDialect().sqlToQuery(execute.mock.calls[0]![0]).params).toContain(
        "Role-playing (RPG)",
      );
      for (const query of [
        "genre=Role-playing%20%28RPG%29",
        "genre=Role-playing+(RPG)",
        "genre=Role-playing+%28RPG%29&page=1",
        "genre=Shooter&genre=Indie",
        "genre=Shooter&platform=PC",
        "genre=Shooter&age=12",
        "age=12",
        "genre=Unlisted",
      ]) {
        const { data, noindex } = await load(query);
        expect([query, noindex, data["collection"]]).toEqual([query, true, null]);
      }
      useEnv(collectionsEnv(vi.fn().mockResolvedValue(rows), true, "false"));
      const off = await load("genre=Shooter");
      expect([off.noindex, off.data["collection"]]).toEqual([true, null]);
      useEnv(collectionsEnv(vi.fn().mockResolvedValue([])));
      const empty = await load("genre=Shooter");
      expect([empty.noindex, empty.data["collection"]]).toEqual([true, null]);
    });
  });

  it("adds rank sorts behind the ranks flag and keeps Community ranks to tiers", async () => {
    const ranked = [
      { ...row, rank: "7" },
      { ...row, rank: "1500" },
      { ...row, rank: null },
    ];
    const execute = vi.fn().mockResolvedValue(ranked);
    useEnv(
      baseEnv({
        ...{ IGDB_GAMES_ENABLED: "true", GAMES_INDEX_ENABLED: "true" },
        ...{ GAME_RANKS_ENABLED: "true", STEAM_LINKING_ENABLED: "true", ADMIN_DB: { execute } },
      }),
    );
    const wanted = (await loads.gamesLoad(guestArgs(`${origin}/games?sort=most-wanted`))) as {
      games: { rank?: string | null }[];
      rank: unknown;
    };
    expect(wanted.games.map((game) => game.rank)).toEqual(["Community Top 100", null, null]);
    expect(wanted.rank).toMatchObject({
      label: "Most wanted",
      source: "Together We Own wishlists",
    });
    assertNoMemberBytes(serializePayload(wanted), "/games");
    const played = (await loads.gamesLoad(guestArgs(`${origin}/games?sort=most-played`))) as {
      games: { rank?: string | null }[];
    };
    expect(played.games.map((game) => game.rank)).toEqual(["Global #7", "Global #1500", null]);
    const mirror = "https://mirror.example.test";
    const sellers = (await loads.gamesLoad(guestArgs(`${mirror}/games?sort=top-sellers`))) as {
      games: { rank?: string | null }[];
      rank: unknown;
    };
    expect(sellers.games.map((game) => game.rank)).toEqual(["Global #7", "Global #1500", null]);
    expect(sellers.rank).toMatchObject({
      label: "Top sellers",
      scope: "global",
      detail: "Steam Top Sellers",
      source: "Steam Charts",
      url: "https://store.steampowered.com/charts/topselling/global",
    });
    assertNoMemberBytes(serializePayload(sellers), "/games");
    const listed = (await loads.gamesLoad(guestArgs(`${mirror}/games`))) as {
      sorts: { value: string }[];
      games: object[];
    };
    expect(listed.sorts.map(({ value }) => value)).toEqual([
      "popular",
      "release",
      "name",
      "most-played",
      "top-sellers",
    ]);
    expect(listed.games[0]).not.toHaveProperty("rank");
    execute.mockClear();
    const mirrorPlayed = (await loads.gamesLoad(guestArgs(`${mirror}/games?sort=most-played`))) as {
      games: { rank?: string | null; community: unknown }[];
    };
    expect(mirrorPlayed.games[0]).toMatchObject({ rank: "Global #7", community: null });
    expect(execute).toHaveBeenCalledOnce();
    const { sql: statement, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(params).toEqual(expect.arrayContaining(["global", "rank_steam_peak_players"]));
    expect(statement).toContain("stat.value AS rank");
    expect(statement).toContain("ranked.rank::text AS rank");
    expect(params).not.toContain("community");
    expect(statement).not.toMatch(/'community'|rank_community|played_this_month/);

    execute.mockClear();
    await expect(
      loads.gamesLoad(guestArgs(`${mirror}/games?sort=most-wanted`)),
    ).rejects.toMatchObject({ status: 404 });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["most-played", "top-sellers"])(
    "keeps the %s rank sort on preset, filter form, canonical and page links",
    async (sort) => {
      const execute = vi.fn().mockResolvedValue(rows);
      useEnv(baseEnv({ ...on, GAME_RANKS_ENABLED: "true", ADMIN_DB: { execute } }));
      const query = `preset=acclaimed&sort=${sort}`;
      const data = await loads.gamesLoad(guestArgs(`${origin}/games?${query}&page=2`));
      expect(data).toMatchObject({
        sort,
        canonical: `${origin}/games?${query}&page=2`,
        prevHref: `/games?${query}`,
        nextHref: `/games?${query}&page=3`,
        filters: { sort },
      });
    },
  );

  it("keeps the minimum Steam rating on sort and page links without exposing Community data", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    useEnv(baseEnv({ ...on, STEAM_LINKING_ENABLED: "true", ADMIN_DB: { execute } }));
    const mirror = "https://mirror.example.test";
    const search = "review_min=80&sort=name&page=2";
    const setHeaders = vi.fn();
    const data = (await loads.gamesLoad({
      ...guestArgs(`${mirror}/games?${search}`),
      setHeaders,
    })) as { games: unknown[] };
    expect(data).toMatchObject({
      canonical: `${origin}/games?${search}`,
      filters: { reviewMin: "80", sort: "name", active: true },
      prevHref: "/games?review_min=80&sort=name",
      nextHref: "/games?review_min=80&sort=name&page=3",
      sorts: expect.arrayContaining([
        {
          value: "release",
          label: "Newest",
          href: "/games?review_min=80&sort=release",
          current: false,
        },
      ]),
    });
    expect(data.games).toHaveLength(24);
    expect(data.games[0]).toEqual({
      ...card,
      releaseDate: null,
      community: null,
      priceUsdCents: null,
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    assertNoMemberBytes(serializePayload(data), "/games");
  });

  it("keeps the submitted critic floor with platform, sort and pagination", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    const setHeaders = vi.fn();
    useEnv(filtersEnv(execute, false));
    const query = "platform=Mac&critic=90&sort=name";
    const data = await loads.gamesLoad({
      ...guestArgs(`${origin}/games?${query}&page=2`),
      setHeaders,
    });
    expect(data).toMatchObject({
      canonical: `${origin}/games?${query}&page=2`,
      filters: { critic: "90", sort: "name" },
      prevHref: `/games?${query}`,
      nextHref: `/games?${query}&page=3`,
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    const sql = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(sql.params).toEqual(["Mac", 90, 25, 24]);
  });

  it("searches published titles without enabling the optional catalog filters", async () => {
    const execute = vi.fn().mockResolvedValueOnce(rows).mockResolvedValue([]);
    enable(execute, "false");
    const setHeaders = vi.fn();
    const data = await loads.gamesLoad({
      ...guestArgs(`${origin}/games?q=Portal&platform=Mac&sort=name&page=2`),
      setHeaders,
    });
    expect(data).toMatchObject({
      titleSearch: { value: "Portal", clearHref: "/games?sort=name" },
      canonical: `${origin}/games?q=Portal&sort=name&page=2`,
      prevHref: "/games?q=Portal&sort=name",
      nextHref: "/games?q=Portal&sort=name&page=3",
      filters: null,
      discovery: null,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]![0]).params).toEqual([
      "%Portal%",
      25,
      24,
    ]);
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });
    assertNoMemberBytes(serializePayload(data), "/games title search");
    const empty = await loads.gamesLoad(guestArgs(`${origin}/games?q=missing`));
    expect(empty).toMatchObject({ games: [], titleSearch: { value: "missing" } });
    await expect(loads.gamesLoad(guestArgs(`${origin}/games?q=x&q=y`))).rejects.toMatchObject({
      status: 404,
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("ignores filter parameters while the filters flag is off", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    useEnv(
      baseEnv({ IGDB_GAMES_ENABLED: "true", GAMES_INDEX_ENABLED: "true", ADMIN_DB: { execute } }),
    );
    const data = await loads.gamesLoad(guestArgs(`${origin}/games?preset=free&critic=500`));
    expect(data).toMatchObject({ sort: "popular", preset: null, canonical: `${origin}/games` });
    await expect(loads.gamesLoad(guestArgs(`${origin}/games?sort=critic`))).rejects.toMatchObject({
      status: 404,
    });
    expect(data).toMatchObject({ filters: null });
    const blank = await loads.gamesLoad(
      guestArgs(`${origin}/games?price_max=&when=&review_min=bad`),
    );
    expect(blank).toMatchObject({ filters: null });
  });

  it("drops blank form fields and orders ranges with a redirect before a read", async () => {
    const execute = vi.fn();
    useEnv(filtersEnv(execute));
    await expect(
      loads.gamesLoad(
        guestArgs(`${origin}/games?price_min=&price_max=10&when=&critic=&platform=Mac`),
      ),
    ).rejects.toMatchObject({ status: 303, location: "/games?price_max=10&platform=Mac" });
    await expect(loads.gamesLoad(guestArgs(`${origin}/games?when=`))).rejects.toMatchObject({
      status: 303,
      location: "/games",
    });
    await expect(
      loads.gamesLoad(guestArgs(`${origin}/games?ttb=&genre=RPG&sort=name`)),
    ).rejects.toMatchObject({
      status: 303,
      location: "/games?genre=RPG&sort=name",
    });
    await expect(loads.gamesLoad(guestArgs(`${origin}/games?ttb=05`))).rejects.toMatchObject({
      status: 303,
      location: "/games?ttb=5",
    });
    await expect(
      loads.gamesLoad(guestArgs(`${origin}/games?from=2025&to=2020&price_min=10&price_max=5.0`)),
    ).rejects.toMatchObject({
      status: 303,
      location: "/games?from=2020&to=2025&price_min=5&price_max=10",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("prefills the filter form and lists presets and filter sorts", async () => {
    useEnv(filtersEnv(vi.fn().mockResolvedValue(rows)));
    const data = (await loads.gamesLoad(
      guestArgs(
        `${origin}/games?preset=under-10&price_min=2&low=1&from=2020&when=upcoming&platform=Mac&platform=Amiga&genre=RPG&sort=name`,
      ),
    )) as { filters: Record<string, unknown>; sorts: { value: string }[] };
    expect(data.sorts.map((sort) => sort.value)).toEqual([
      ...["popular", "release", "name", "critic", "soonest", "price"],
    ]);
    expect(data.filters).toMatchObject({ sort: "name", priceMax: "9.99", when: "upcoming" });
    expect(data.filters).not.toHaveProperty("preset");
    const current = { label: "Under $10", href: "/games?preset=under-10", current: true };
    expect(data.filters.presets).toContainEqual({ value: "under-10", ...current });

    useEnv(filtersEnv(vi.fn().mockResolvedValue(rows), false));
    const plain = (await loads.gamesLoad(guestArgs(`${origin}/games`))) as typeof data;
    const presets = (plain.filters.presets as { value: string }[]).map((p) => p.value);
    expect(presets).toEqual(["new", "upcoming", "acclaimed"]);
    expect(plain.filters).toMatchObject({ deals: false, active: false, hidden: [] });
    expect(plain.sorts.map((sort) => sort.value)).not.toContain("price");
  });

  it("opens the pre-order preset with the existing offer filter and keeps it on browse links", async () => {
    const execute = vi.fn().mockResolvedValue(rows);
    const setHeaders = vi.fn();
    useEnv({ ...filtersEnv(execute), GAMES_COLLECTIONS_ENABLED: "true" });
    const href = "/games?preset=preorders";
    const open = await loads.gamesLoad({ ...guestArgs(`${origin}/games`), setHeaders });
    expect(open).toMatchObject({
      filters: {
        presets: expect.arrayContaining([
          expect.objectContaining({ value: "preorders", label: "Pre-orders", href }),
        ]),
      },
    });
    execute.mockClear();

    const selected = await loads.gamesLoad({ ...guestArgs(`${origin}${href}`), setHeaders });
    const { sql } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(sql).toContain("d.price_minor > 0");
    expect(selected).toMatchObject({
      sort: "soonest",
      canonical: `${origin}${href}`,
      collection: null,
      nextHref: `${href}&page=2`,
      filters: {
        preorder: true,
        presets: expect.arrayContaining([
          expect.objectContaining({ value: "preorders", href, current: true }),
        ]),
      },
      sorts: expect.arrayContaining([
        expect.objectContaining({ value: "name", href: `${href}&sort=name` }),
      ]),
    });
    expect(setHeaders).toHaveBeenCalledWith({ "X-Robots-Tag": "noindex, follow" });

    execute.mockClear();
    useEnv(filtersEnv(execute, false));
    await expect(loads.gamesLoad(guestArgs(`${origin}${href}`))).rejects.toMatchObject({
      status: 404,
    });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("Kit static-leaf anonymous payloads", () => {
  it("GET /about serves its leaf with no member bytes", async () => {
    useEnv(baseEnv());
    const data = await loads.aboutLoad(guestArgs("https://next.example.test/about"));
    expect(serializePayload(data)).toContain("next.example.test");
    assertNoMemberBytes(serializePayload(data), "GET /about");
  });

  it("GET /faq serves its leaf with no member bytes", async () => {
    useEnv(baseEnv());
    const data = await loads.faqLoad({ setHeaders: () => {} });
    expect(serializePayload(data)).toContain("next.example.test");
    assertNoMemberBytes(serializePayload(data), "GET /faq");
  });

  it("GET /rules serves its leaf with no member bytes", async () => {
    useEnv(baseEnv());
    const data = await loads.rulesLoad({ setHeaders: () => {} });
    expect(serializePayload(data)).toContain("next.example.test");
    assertNoMemberBytes(serializePayload(data), "GET /rules");
  });

  it("GET /privacy serves its leaf with no member bytes", async () => {
    useEnv(baseEnv());
    const data = await loads.privacyLoad({ setHeaders: () => {} });
    expect(serializePayload(data)).toContain("next.example.test");
    assertNoMemberBytes(serializePayload(data), "GET /privacy");
  });

  it("GET /tools/timezone-planner omits identity locals and rejected regions", async () => {
    const url = new URL("/tools/timezone-planner", "https://next.example.test");
    url.searchParams.set("region", PROBE_EMAIL);
    const payload = serializePayload(
      await loads.plannerLoad({
        request: new Request(url),
        url,
        locals: { session: { userId: PROBE_SNOWFLAKE, token: PROBE_SESSION } },
        setHeaders: vi.fn(),
      }),
    );
    expect(payload).toContain("data-timezone-planner");
    assertNoMemberBytes(payload, `GET ${url.pathname}`);
  });

  it("GET /tools/timezone-planner caches by build and Central Saturday", async () => {
    const entries = new Map<string, Response>();
    let now = Date.parse("2027-07-11T04:59:58Z");
    const headers = {
      "cache-control": "private, no-store",
      "content-type": "text/html",
      "content-security-policy": "script-src 'self'",
      vary: PLANNER_VARY,
    };
    const send = (version: number) =>
      renderPlannerWithEdgeCache(
        new Request(`https://togetherweown.com${PLANNER_PATH}`),
        { id: `${version}1111111-2222-4333-8444-555555555555` },
        () => {},
        async () => new Response("planner", { headers }),
        async () => ({
          match: async (key) => entries.get(new Request(key).url)?.clone(),
          put: async (key, response) => void entries.set(new Request(key).url, response),
        }),
        () => now,
      );
    expect((await send(1)).headers.get("x-two-planner-cache")).toBe("miss");
    const hit = await send(1);
    expect(hit.headers.get("x-two-planner-cache")).toBe("hit");
    expect(hit.headers.get("cache-control")).toBe("private, no-store");
    now += 2000;
    expect((await send(1)).headers.get("x-two-planner-cache")).toBe("miss");
    expect((await send(1)).headers.get("cache-control")).toBe("private, max-age=300");
    expect((await send(2)).headers.get("x-two-planner-cache")).toBe("miss");
  });

  it("GET /tools/crossplay-checker omits identity locals and unmatched search text", async () => {
    const path = "/tools/crossplay-checker";
    const url = new URL(path, "https://next.example.test");
    url.searchParams.set("q", PROBE_EMAIL);
    const setHeaders = vi.fn();
    const data = await loads.crossplayLoad({
      url,
      locals: { session: { userId: PROBE_SNOWFLAKE, token: PROBE_SESSION } },
      setHeaders,
    });
    expect(data).toMatchObject({ filters: { query: "" }, results: [] });
    expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "private, no-store" });
    assertNoMemberBytes(serializePayload(data), `GET ${path}`);
  });

  it("GET /tools/game-picker omits identity locals and an unrecognized game slug", async () => {
    const url = new URL("/tools/game-picker?platforms=crossplay&size=4", "https://example.test");
    url.searchParams.set("game", PROBE_EMAIL);
    const setHeaders = vi.fn();
    const locals = { session: { userId: PROBE_SNOWFLAKE, token: PROBE_SESSION } };
    const data = await loads.gamePickerLoad({ url, locals, setHeaders });
    expect(data).toMatchObject({ submitted: true, pick: null });
    expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });
    assertNoMemberBytes(serializePayload(data), `GET ${url.pathname}`);
  });
});

describe("Kit GET /join anonymous payload", () => {
  it("serves aggregates only: no member usernames, emails or snapshot keys", async () => {
    useEnv(baseEnv());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(hostileWidgetJson())),
    );
    const args = (): AnyLoadArgs => ({
      url: new URL("https://example.test/join"),
      request: new Request("https://example.test/join", { method: "GET" }),
      cookies: { delete: () => {} },
      setHeaders: () => {},
    });

    const cold = await loads.joinLoad(args());
    expect(cold["widgetSnapshot"]).toBeNull();
    expect(shared().pending).toHaveLength(1);
    await Promise.all(shared().pending);

    const data = await loads.joinLoad(args());
    const snapshot = data["widgetSnapshot"] as Record<string, unknown> | null;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.["presenceCount"]).toBe(42);

    assertNoMemberBytes(serializePayload(data), "GET /join", [
      '"members"',
      '"status"',
      '"fetchedAt"',
      '"guildId"',
    ]);
  });
});

describe("Kit GET /hotzones anonymous payload", () => {
  it("serves computed aggregates with no member bytes", async () => {
    useEnv(
      baseEnv({
        ADMIN_DB: fakeDb(
          storedFixture({
            attempts: hostileAttempts(),
            profiles: hostileProfiles(),
            eventsCount: 1,
          }),
        ),
      }),
    );
    const data = await loads.hotzonesLoad(guestArgs("https://example.test/hotzones"));

    expect(data["season"]).toBe("all");
    expect(data["joinsTotal"]).toBe(3);
    expect(data["eventCount"]).toBe(1);

    assertNoMemberBytes(serializePayload(data), "GET /hotzones");
  });
});

describe("Kit GET /hotzones/:signal anonymous payloads", () => {
  it("joins serves the live aggregate with no member bytes", async () => {
    useEnv(
      baseEnv({
        ADMIN_DB: fakeDb(
          storedFixture({
            attempts: hostileAttempts(),
            profiles: hostileProfiles(),
            eventsCount: 1,
          }),
        ),
      }),
    );
    const data = await loads.signalLoad({
      ...guestArgs("https://example.test/hotzones/joins"),
      params: { signal: "joins" },
    });

    expect(data["signal"]).toBe("joins");
    expect(data["estimated"]).toBe(false);
    expect(data["total"]).toBe(3);
    expect(data["eventCount"]).toBe(1);

    assertNoMemberBytes(serializePayload(data), "GET /hotzones/joins");
  });

  it("voice serves the seeded estimate with no member bytes", async () => {
    useEnv(baseEnv({ ADMIN_DB: fakeDb(storedFixture()) }));
    const data = await loads.signalLoad({
      ...guestArgs("https://example.test/hotzones/voice"),
      params: { signal: "voice" },
    });

    expect(data["signal"]).toBe("voice");
    expect(data["estimated"]).toBe(true);
    expect(data["total"]).toBe(priorGrid("voice").total);

    assertNoMemberBytes(serializePayload(data), "GET /hotzones/voice");
  });

  it("games serves the seeded estimate with no member bytes", async () => {
    useEnv(baseEnv({ ADMIN_DB: fakeDb(storedFixture()) }));
    const data = await loads.signalLoad({
      ...guestArgs("https://example.test/hotzones/games"),
      params: { signal: "games" },
    });

    expect(data["signal"]).toBe("games");
    expect(data["estimated"]).toBe(true);
    expect(data["total"]).toBe(priorGrid("games").total);

    assertNoMemberBytes(serializePayload(data), "GET /hotzones/games");
  });
});

describe("member-gated negative controls", () => {
  it("member board keeps its audited reads: hostile ranking rows still served to members", async () => {
    const ranked = [
      { userId: PROBE_SNOWFLAKE, username: PROBE_USERNAME, count: 5 },
      { userId: PROBE_SNOWFLAKE_2, username: PROBE_EMAIL, count: 3 },
      { userId: PROBE_SNOWFLAKE_3, username: PROBE_USERNAME_2, count: 1 },
    ];
    const data = await loadMembersBoardData({
      env: { APP_URL: "https://example.test" } as never,
      session: { status: "authenticated", userId: PROBE_SNOWFLAKE_2, member: true } as never,
      seasonParam: null,
      scopeParam: null,
      activityParam: null,
      setHeaders: () => {},
      dbForFn: async () => ({}) as never,
      loadRankingFn: async () => ranked,
      queueBoardViewFn: () => {},
    });

    expect(data.rows.map((row) => row.username)).toEqual([
      PROBE_USERNAME,
      PROBE_EMAIL,
      PROBE_USERNAME_2,
    ]);
    expect(findMemberBytes(serializePayload(data))).toContain(PROBE_USERNAME);
  });

  it("member profile keeps its audited read: hostile member record still served to members", async () => {
    const member: MemberView = {
      id: PROBE_SNOWFLAKE_3,
      username: PROBE_USERNAME,
      avatar: null,
      bio: PROBE_USERNAME_2,
      games: ["hostile-game"],
      timezone: "Europe/London",
    };
    const outcome = await resolveKitProfile(
      {
        session: {
          status: "authenticated",
          session: {
            userId: PROBE_SNOWFLAKE_3,
            username: PROBE_USERNAME,
            avatar: null,
            member: true,
            moderator: false,
          },
        },
        requestedId: PROBE_SNOWFLAKE_3,
        joinResult: null,
        url: "https://example.test/profile",
      },
      {
        store: {
          find: async () => member,
          save: async () => {},
        },
        sessionSecret: "test-session-secret-at-least-32-bytes-long",
      },
    );

    expect(outcome.kind).toBe("ok");
    expect(outcome.kind === "ok" ? outcome.member.username : null).toBe(PROBE_USERNAME);
    expect(findMemberBytes(serializePayload(outcome))).toContain(PROBE_USERNAME);
  });
});
