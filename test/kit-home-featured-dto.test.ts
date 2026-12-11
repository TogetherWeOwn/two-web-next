// Kit home featured DTO pins: the cached load serves exactly the six
// VisibleFeatured display fields with the live window evaluated at the load
// instant — no scheduling bounds leak into the serialized load data.
//
// Builder-owned companion to the guest-cache acceptance suite (which this card
// must not edit): these pins answer the Paperclip Review findings on the
// cached move with a projection-aware fake. The fake distinguishes the direct
// six-column visible read from the eight-column published-base read by
// inspecting the SELECT list before `from "featured_contents"` (both queries
// mention starts_at — the visible one only in WHERE), returns the unfiltered
// published base for the base leg, and window-filters only the direct leg.
// A fake that prefilters the base or truncates it to six columns makes the
// window pin vacuous: the epoch mutant below would stay green.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { events } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { listVisibleFeatured } from "../src/featured";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

vi.mock("postgres", () => ({
  default: vi.fn(() => {
    throw new Error("database unavailable");
  }),
}));

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const routePath = join(root, "web/src/routes/+page.server.ts");
const homeCachePath = join(root, "src/home-cache.ts");

const ENV_KEY = "__kitHomeFeaturedDtoEnv";

type KitHomeLoadArgs = {
  url: URL;
  request: Request;
  locals: { status?: string; session?: unknown; joinResult?: unknown };
  cookies: { delete: (name: string, options: Record<string, unknown>) => void };
  setHeaders: (headers: Record<string, string>) => void;
};

type KitHomeLoadData = {
  upcomingEvents: Array<{ title: string } & Record<string, unknown>>;
  eventsUnavailable: boolean;
  featured: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

type KitHomeLoad = (args: KitHomeLoadArgs) => Promise<KitHomeLoadData>;

let load: KitHomeLoad;
let resetHomeGuestCache: () => void;
let scratch = "";

function setSharedEnv(next: Env): void {
  const current = (globalThis as Record<string, unknown>)[ENV_KEY] as Record<string, unknown>;
  for (const key of Object.keys(current)) delete current[key];
  Object.assign(current, next);
}

beforeAll(async () => {
  // Same bundle harness as the guest-cache acceptance suite: the real route
  // load plus the real shared cache module, only the Worker env stubbed.
  (globalThis as Record<string, unknown>)[ENV_KEY] = {};
  scratch = mkdtempSync(join(tmpdir(), "kit-home-featured-dto-"));
  const outfile = join(scratch, "kit-home-load-bundle.mjs");
  await build({
    stdin: {
      contents: [
        `import { env } from "cloudflare:workers";`,
        `import { load as routeLoad } from ${JSON.stringify(routePath)};`,
        `import { prepareKitHomePanels } from ${JSON.stringify(join(root, "src/kit-home-panels.ts"))};`,
        `export const load = async (args) => routeLoad({ ...args, locals: { ...args.locals, homePanels: await prepareKitHomePanels(env, args.request) } });`,
        `export { __resetHomeGuestCacheForTests as resetHomeGuestCache } from ${JSON.stringify(homeCachePath)};`,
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
    plugins: [
      {
        name: "kit-home-featured-dto-env",
        setup(plugin) {
          plugin.onResolve({ filter: /^(cloudflare:workers|postgres)$/ }, ({ path }) => ({
            path,
            namespace: "kit-home-featured-dto",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "kit-home-featured-dto" }, ({ path }) => ({
            contents:
              path === "postgres"
                ? `export default () => Object.assign(async (sql) => {
                    const fixture = globalThis[${JSON.stringify(ENV_KEY)}];
                    const query = sql.join("");
                    fixture.TEST_BOT_QUERIES?.push(query);
                    if (query.includes("web_v1.live_counts")) {
                      if (fixture.TEST_LIVE_ERROR) throw new Error("live view unavailable");
                      return fixture.TEST_COUNTS_ROW ? [fixture.TEST_COUNTS_ROW] : [];
                    }
                    if (query.includes("web_v1.rank_counts")) {
                      if (fixture.TEST_RANKS_ERROR) throw new Error("rank view unavailable");
                      return fixture.TEST_RANK_ROWS ?? [];
                    }
                    throw new Error("unexpected bot query");
                  }, { end: async () => {} });`
                : `export const env = globalThis[${JSON.stringify(ENV_KEY)}];`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = (await import(pathToFileURL(outfile).href)) as unknown as {
    load: KitHomeLoad;
    resetHomeGuestCache: () => void;
  };
  load = mod.load;
  resetHomeGuestCache = mod.resetHomeGuestCache;
}, 60000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[ENV_KEY];
});

afterEach(() => {
  resetHomeGuestCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const baseEnv: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "guild-id",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
};

const DISPLAY_KEYS = ["body", "id", "imageAlt", "imageUrl", "title", "url"];

// Positional projection: id, title, body, url, imageUrl, imageAlt, startsAt,
// endsAt. Bounds are ISO instants (or null); ISO strings compare
// lexicographically, like the acceptance fake.
function featuredRow(id: number, title: string, startsAt: string | null, endsAt: string | null) {
  return [id, title, `Featured body ${id}`, null, null, null, startsAt, endsAt];
}

function fixture(featuredRows: unknown[][], options: { failMemberRsvps?: boolean } = {}) {
  let memberRsvpQueries = 0;
  const columns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
  const eventStartsAt = new Date(Date.now() + 3600_000);
  const event = {
    id: 1,
    eventKey: "game-night-1",
    title: "Game night 1",
    organizer_name: "Synthetic Host",
    startsAt: eventStartsAt,
    endsAt: new Date(eventStartsAt.getTime() + 7200_000),
  };
  const db = drizzle(async (sql: string) => {
    if (sql.includes('from "featured_contents"')) {
      // SELECT-list inspection: the published-base read selects starts_at /
      // ends_at, the direct visible read only filters on them in WHERE.
      const selectList = sql.slice(0, sql.indexOf('from "featured_contents"'));
      const isBaseRead = selectList.includes('"starts_at"');
      if (isBaseRead) return { rows: featuredRows };
      const nowIso = new Date().toISOString();
      return {
        rows: featuredRows
          .filter((row) => {
            const startsAt = row[6] as string | null;
            const endsAt = row[7] as string | null;
            return (
              (startsAt === null || startsAt <= nowIso) && (endsAt === null || endsAt > nowIso)
            );
          })
          .map((row) => row.slice(0, 6)),
      };
    }
    if (sql.includes("set_config")) return { rows: [] };
    if (sql.includes('"timezone"') && !sql.includes('"title"')) return { rows: [] };
    if (sql.includes("discord_event_id") && !sql.includes('"title"')) return { rows: [] };
    if (sql.includes('from "rsvps"')) {
      if (sql.includes('inner join "events"')) {
        memberRsvpQueries++;
        if (options.failMemberRsvps) throw new Error("RSVP read failed");
        return { rows: [[memberLocals.session.userId, event.eventKey, "going", null]] };
      }
      return { rows: [] };
    }
    if (sql.includes('from "events"')) {
      return {
        rows: [
          columns.map((key) => {
            const value =
              (event as Record<string, unknown>)[key] ?? (key === "status" ? "published" : null);
            return value instanceof Date ? value.toISOString() : value;
          }),
        ],
      };
    }
    return { rows: [] };
  }) as unknown as Db;
  Object.assign(db, { transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(db) });
  const discord = {
    upcoming: async () => [],
    lastReadFailed: () => false,
  };
  const env = { ...baseEnv, ADMIN_DB: db, DISCORD_EVENTS: discord } as Env;
  return { db, env, use: () => setSharedEnv(env), memberRsvpQueries: () => memberRsvpQueries };
}

function loadArgs(locals: KitHomeLoadArgs["locals"] = { status: "guest" }): KitHomeLoadArgs {
  const url = new URL("https://example.test/");
  return {
    url,
    request: new Request(url, { method: "GET" }),
    locals,
    cookies: { delete: () => {} },
    setHeaders: () => {},
  };
}

const memberLocals = {
  status: "authenticated",
  session: {
    userId: "123456789012345678",
    username: "Member",
    avatar: null,
    member: true,
    moderator: false,
  },
} satisfies KitHomeLoadArgs["locals"];

describe("Kit home shares one settled live counts read", () => {
  let renderPage: RenderPage;
  let cleanup: () => void;

  beforeAll(async () => {
    ({ renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/+page.svelte"));
  }, 60000);
  afterAll(() => cleanup?.());

  it.each([
    { state: "fresh", age: 0, legacyCount: 42, stale: false },
    { state: "hero stale, legacy fresh", age: 300_000, legacyCount: 42, stale: true },
    { state: "both stale", age: 600_000, legacyCount: null, stale: true },
    { state: "live view unavailable", age: 0, legacyCount: null, liveError: true },
    { state: "rank view unavailable", age: 0, legacyCount: 42, stale: false, ranksError: true },
  ])("renders the same $state result with one live query on cold load", async (scenario) => {
    vi.setSystemTime(new Date("2026-09-30T12:00:00Z"));
    const observedAt = new Date(Date.now() - scenario.age).toISOString();
    const queries: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture([]);
    setSharedEnv(
      Object.assign(f.env, {
        BOT_DATABASE_URL: `postgres://fixture.test/${encodeURIComponent(scenario.state)}`,
        TEST_BOT_QUERIES: queries,
        TEST_COUNTS_ROW: {
          human_member_count: "42",
          online_count: "0",
          counts_updated_at: observedAt,
        },
        TEST_RANK_ROWS: [{ rank_key: "prospect", rank_label: "Fixture Rank", member_count: "24" }],
        TEST_LIVE_ERROR: scenario.liveError,
        TEST_RANKS_ERROR: scenario.ranksError,
      }),
    );
    const args = loadArgs();
    const requestId = "0123456789abcdef-CDG";
    args.request.headers.set("cf-ray", requestId);
    const data = await load(args);
    const counts = {
      memberCount: scenario.legacyCount,
      onlineCount: scenario.legacyCount === null ? null : 0,
      ranks: scenario.ranksError
        ? []
        : [{ key: "prospect", label: "Fixture Rank", memberCount: 24 }],
    };
    const countsSnapshot = scenario.liveError
      ? null
      : { memberCount: 42, onlineCount: 0, observedAt, stale: scenario.stale };
    expect(data.counts).toEqual(counts);
    expect(data.countsSnapshot).toEqual(countsSnapshot);
    const html = renderPage(data);
    expect(html).toBe(renderPage({ ...data, counts, countsSnapshot }));
    if (countsSnapshot) {
      expect(html).toContain('data-testid="member-count"');
      expect(html).toContain("0</strong> online");
    } else {
      expect(html).not.toContain('data-testid="member-count"');
    }
    if (scenario.stale) {
      expect(html).toContain("Last seen");
      expect(html).toContain(`datetime="${observedAt}"`);
    } else {
      expect(html).not.toContain("Last seen");
    }
    expect(html).toContain(scenario.ranksError ? "Legend" : "Fixture Rank");
    expect(queries.filter((query) => query.includes("web_v1.live_counts"))).toHaveLength(1);
    expect(queries.filter((query) => query.includes("web_v1.rank_counts"))).toHaveLength(1);
    await load(args);
    expect(queries).toHaveLength(2);
    expect(info).toHaveBeenCalledTimes(scenario.liveError ? 0 : 1);
    if (!scenario.liveError) {
      expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toEqual({
        event: "home_live_counts_query",
        route: "/",
        request_id: requestId,
        duration_ms: 0,
        build_sha: null,
        release: null,
      });
    }
  });
});

describe("Kit home featured DTO: cached shape matches the direct reader", () => {
  it("loads observed counts for both viewers and keeps host names and RSVPs member-only", async () => {
    const f = fixture([]);
    const observedAt = new Date().toISOString();
    setSharedEnv(
      Object.assign(f.env, {
        BOT_DATABASE_URL: "postgres://fixture.test/home-counts",
        TEST_COUNTS_ROW: { human_member_count: 42, online_count: 0, counts_updated_at: observedAt },
      }),
    );
    const guest = await load(loadArgs());
    expect(guest.upcomingEvents).toHaveLength(1);
    expect(JSON.stringify(guest.upcomingEvents)).not.toContain("Synthetic Host");
    expect(guest.memberRsvps).toEqual([]);

    const member = await load(loadArgs(memberLocals));
    expect(member.upcomingEvents[0]?.organizer_name).toBe("Synthetic Host");
    expect(member.memberRsvps).toEqual([
      { eventKey: "game-night-1", status: "going", syncedToDiscordAt: null },
    ]);
    const snapshot = { memberCount: 42, onlineCount: 0, observedAt, stale: false };
    expect(guest.countsSnapshot).toEqual(snapshot);
    expect(member.countsSnapshot).toEqual(snapshot);
    expect(f.memberRsvpQueries()).toBe(1);
  });

  it("propagates an authenticated member RSVP read failure from the load", async () => {
    const f = fixture([], { failMemberRsvps: true });
    f.use();
    const args = loadArgs({ ...memberLocals, joinResult: "added" });
    const deleteCookie = vi.fn();
    args.cookies.delete = deleteCookie;

    await expect(load(args)).rejects.toMatchObject({ cause: { message: "RSVP read failed" } });
    expect(f.memberRsvpQueries()).toBe(1);
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("serves exactly the six VisibleFeatured fields, equal to listVisibleFeatured", async () => {
    const day = 86_400_000;
    const now = Date.now();
    // Non-null bounds on a live row: the projection must strip them, not just
    // pass nulls through.
    const bounded = featuredRow(
      1,
      "Bounded slot",
      new Date(now - day).toISOString(),
      new Date(now + day).toISOString(),
    );
    const always = featuredRow(2, "Always visible", null, null);
    const f = fixture([bounded, always]);
    f.use();

    const data = await load(loadArgs());
    // No bot source is configured: never claim an observed snapshot.
    expect(data.countsSnapshot).toBeNull();
    expect(data.memberRsvps).toEqual([]);
    expect(data.featured.map((row) => row.title)).toEqual(["Bounded slot", "Always visible"]);
    for (const row of data.featured) {
      expect(Object.keys(row).sort()).toEqual(DISPLAY_KEYS);
    }
    // The serialized load data is what SvelteKit serves at __data.json even
    // with csr=false: bounds must not survive serialization.
    expect(JSON.stringify(data.featured)).not.toContain("startsAt");
    expect(JSON.stringify(data.featured)).not.toContain("endsAt");
    // Exact equality with the direct reader on the same database.
    const direct = await listVisibleFeatured(f.db);
    expect(data.featured).toEqual(direct);
  });

  it("excludes scheduled and expired rows at the load instant", async () => {
    const day = 86_400_000;
    const now = Date.now();
    const visible = featuredRow(1, "Always visible", null, null);
    const scheduled = featuredRow(2, "Scheduled slot", new Date(now + day).toISOString(), null);
    const expired = featuredRow(3, "Expired slot", null, new Date(now - day).toISOString());
    const f = fixture([visible, scheduled, expired]);
    f.use();

    const data = await load(loadArgs());
    // Kills the new Date(0) mutant: at epoch the expired row (endsAt in 2026+)
    // would still be live and surface here.
    expect(data.featured.map((row) => row.title)).toEqual(["Always visible"]);
    const direct = await listVisibleFeatured(f.db);
    expect(data.featured.map((row) => row.title)).toEqual(
      direct.map((row) => (row as { title: string }).title),
    );
  });
});
