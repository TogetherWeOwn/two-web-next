// TOG-12090 (W15c): sitemap + meta-tag rows, island-independent.
//
// Ports the legacy two-web Pest rows that need no RSVP islands:
//   - tests/Feature/SitemapTest.php @ e1e939a (lines 6-86):
//       :6   "advertises the public pages as XML" — home/join/events.index
//            present, profile/login.callback absent, XML content type.
//       :21  "lists published event pages with lastmod, never drafts, gone
//            or gated URLs" — one published /e/{key} row with lastmod =
//            updated_at atom string; draft/cancelled/past excluded; every loc
//            same-host with no /profile, /members/, /events.json, /auth/,
//            /admin leak; the advertised page opens 200 for a guest.
//       :75  "serves a valid sitemap with no events" — static leaves only.
//   - tests/Feature/ShareMetaTagsTest.php @ e1e939a (lines 9-76):
//       :28  "tags the homepage for sharing" — canonical + OG/Twitter set.
//       :39  "tags the join page for sharing" — own canonical + intro.
//       :50  "tags the events page for sharing" — /events canonical, title
//            "Events — Together We Own", community description.
//       :61  "keeps exactly one canonical per page, pointing at itself".
//
// Local fixtures only: pg-proxy DB (no agent-testdb), memory sessions, a
// DISCORD_EVENTS stub. A throwing global fetch proves nothing reaches
// Discord, a preview service or a staging/production database. The sitemap
// rows go through the real GET /sitemap_index.xml route (dbFor reads the
// injected ADMIN_DB); the meta rows through the real page routes.

import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import { events } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { GAMES_GENRE_PAGES } from "../src/games/collection-pages";
import { fetchKitSeo } from "../src/kit-seo-fetch";
import { KIT_SEO_ROUTES } from "../src/kit-seo-routes";
import { JOIN_INTRO } from "../src/pages";
import { dispatchHookRequest } from "../src/route-ownership";
import type { Sql } from "../src/sessions";
import type { EnvWithThrottle } from "../src/throttle";
import { catalogPayloads } from "./fixtures/catalog";
import { isEventProjection, projectEventRow } from "./helpers/pg-proxy-event-projection";
import { withThrottleTx } from "./helpers/throttle-tx-double";

const APP_URL = "https://next.example.test";
const SECRET = "test-session-secret-at-least-32-bytes-long";

const HOME_TITLE = "Together We Own — the lobby is open";
const HOME_DESCRIPTION = "We spent most of our life private. Now you can just turn up.";
const JOIN_TITLE = "Join Together We Own";
const EVENTS_TITLE = "Events — Together We Own";
const EVENTS_DESCRIPTION = "Game nights, tournaments and whatever else the community puts on.";

type EventRow = typeof events.$inferSelect;

let rowSeq = 0;
function eventRow(over: Partial<EventRow> = {}): EventRow {
  const n = ++rowSeq;
  const start = new Date(Date.UTC(2030, 0, 10 + n, 20));
  const end = new Date(start.getTime() + 7200_000);
  return {
    id: n,
    icsSequence: 1n,
    eventKey: `01ARZ3NDEKTSV4RRFFQ69G5FA${String(n).padStart(2, "0")}`,
    title: `Game night ${n}`,
    game: null,
    description: null,
    startsAt: start,
    endsAt: end,
    timezone: "UTC",
    location: null,
    capacity: null,
    status: "published",
    discordEventId: null,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    rsvpOpen: true,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: start,
    updatedAt: start,
    syncRevision: 1,
    syncedRevision: 0,
    ...over,
  };
}

// pg-proxy answers the queries the sitemap + /events routes issue:
// sitemapEvents (status = published, order by starts_at), the /events
// calendar reads (upcoming/past by ends_at, identity probes, RSVP counts)
// and the member-data access-log write. Anything else throws, so a new
// query shape fails loudly instead of silently returning empty rows.
function harness(rows: EventRow[]) {
  const columns = Object.keys(getTableColumns(events)) as (keyof EventRow)[];
  const encode = (row: EventRow) =>
    columns.map((k) => (row[k] instanceof Date ? (row[k] as Date).toISOString() : row[k]));
  const db = drizzle(async (sql, params) => {
    if (sql.includes('from "rsvps"')) return { rows: [] };
    if (sql.startsWith('select "discord_event_id" from "events"')) return { rows: [] };
    if (sql.startsWith('insert into "member_data_access_logs"') || sql.startsWith("SET LOCAL"))
      return { rows: [] };
    if (sql.includes('from "events"')) {
      // sitemapEvents filters status = published; calendar reads filter on
      // ends_at. Honor both, then encode full rows in column order.
      let out = rows;
      if (sql.includes('"status" =') || sql.includes("= 'published'") || sql.includes("status")) {
        out =
          params.length > 0 && typeof params[0] === "string"
            ? rows.filter((r) => r.status === params[0])
            : rows.filter((r) => r.status === "published");
      }
      if (/"ends_at" </.test(sql)) out = out.filter((r) => r.endsAt < new Date());
      else if (/"ends_at" >=/.test(sql)) out = out.filter((r) => r.endsAt >= new Date());
      // The sitemap read selects a byte-admitted projection, mapped by position.
      if (isEventProjection(sql))
        return {
          rows: out.map((row) =>
            projectEventRow(sql, params, row, (v) => (v instanceof Date ? v.toISOString() : v)),
          ),
        };
      return { rows: out.map(encode) };
    }
    throw new Error(`Unexpected sitemap-meta fixture query: ${sql}`);
  });
  Object.assign(db, {
    transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(db as unknown as Db),
  });
  const env = {
    APP_URL,
    SESSION_SECRET: SECRET,
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_GUILD_ID: "guild-id",
    DISCORD_INVITE_URL: "https://discord.gg/configured",
    DISCORD_CLIENT_SECRET: "client-secret",
    DISCORD_BOT_TOKEN: "bot-token",
    ADMIN_DB: db as unknown as Db,
    DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
  } as unknown as Env;
  return { env, request: (path: string, init?: RequestInit) => app.request(path, init, env) };
}

beforeEach(() => {
  // Even a swallowed fetch error is a test failure: nothing reaches Discord,
  // a preview service or a staging/production database in this suite.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("sitemap-meta tests must remain local");
    }),
  );
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("Kit sitemap catalog and read admission", () => {
  const path = "/sitemap_index.xml";

  it("includes only valid catalog slugs for Kit when the catalog flags are on", async () => {
    const dialect = new PgDialect();
    const queryGames = vi.fn(async () => [{ slug: "game-night" }, { slug: "bad/slug" }]);
    const db = Object.assign(
      drizzle(async () => ({ rows: [] })),
      {
        execute: (q: SQL) =>
          dialect.sqlToQuery(q).sql.includes("FROM (VALUES") ? [] : queryGames(),
      },
    );
    const env = {
      ...harness([]).env,
      ADMIN_DB: db,
      DEALS_HUB_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
    };

    const legacy = await app.request(path, {}, env);
    expect(await legacy.text()).not.toMatch(/<loc>[^<]+\/(?:deals|games\/)/);
    expect(queryGames).not.toHaveBeenCalled();

    const response = await fetchKitSeo(new Request(`${APP_URL}${path}`), env);
    expect(response?.status).toBe(200);
    const xml = await response?.text();
    expect(xml).toContain(`<loc>${APP_URL}/deals</loc>`);
    expect(xml).toContain(`<loc>${APP_URL}/deals?view=games</loc>`);
    expect(xml).not.toContain("?store=");
    expect(xml).toContain(`<loc>${APP_URL}/games/game-night</loc>`);
    expect(xml).not.toContain("bad/slug");
    expect(queryGames).toHaveBeenCalledTimes(1);
  });

  const humbleOffer = catalogPayloads[1].row;
  const steamOffer = {
    ...humbleOffer,
    storeKey: "steam",
    name: "Steam",
    network: "steam",
    linkMethod: "none",
    productHosts: ["store.steampowered.com"],
    product_url: "https://store.steampowered.com/app/400/",
  };

  it("reads store candidates once and lists only store pages with verified offers", async () => {
    const dialect = new PgDialect();
    const storeRead = vi.fn(async (_query: { sql: string; params: unknown[] }) => [
      { ...humbleOffer, enabled: false },
      { ...humbleOffer, product_url: "https://lookalike.example/store/example-game" },
      steamOffer,
      { ...steamOffer, storeKey: "2game" },
    ]);
    const db = Object.assign(
      drizzle(async () => ({ rows: [] })),
      {
        execute: (q: SQL) => storeRead(dialect.sqlToQuery(q)),
      },
    );
    const env = { ...harness([]).env, ADMIN_DB: db, DEALS_HUB_ENABLED: "true" };
    const request = new Request(`${APP_URL}${path}`);

    const response = await fetchKitSeo(request, env);
    expect(response?.status).toBe(200);
    const xml = await response?.text();
    expect(xml).toContain(`<loc>${APP_URL}/deals</loc>`);
    expect(xml?.match(/<loc>[^<]+\?store=[^<]+<\/loc>/g)).toEqual([
      `<loc>${APP_URL}/deals?store=steam</loc>`,
    ]);
    expect(storeRead).toHaveBeenCalledTimes(1);
    const { sql, params } = storeRead.mock.calls[0]![0];
    expect(params.slice(0, 2)).toEqual(["humble-bundle", "steam"]);
    expect(sql).toContain("CROSS JOIN LATERAL");
    expect(sql).toContain("g.allowlisted AND g.fetched_at IS NOT NULL AND s.enabled");
    expect(sql).toContain("d.observed_at <= now() AND d.valid_until > now()");
    expect(sql).toContain("s.store_key = stores.key AND (d.is_discounted OR d.price_minor = 0)");
    expect(sql).toMatch(/ORDER BY g\.name, d\.id\s+LIMIT 100\)/);

    storeRead.mockResolvedValueOnce([humbleOffer]);
    const otherXml = await (await fetchKitSeo(request, env))?.text();
    expect(otherXml?.match(/<loc>[^<]+\?store=[^<]+<\/loc>/g)).toEqual([
      `<loc>${APP_URL}/deals?store=humble</loc>`,
    ]);
    expect(storeRead).toHaveBeenCalledTimes(2);
  });

  it("keeps the hub and static links when the store read fails", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("Catalog unavailable"));
    const env = {
      ...harness([]).env,
      ADMIN_DB: Object.assign(
        drizzle(async () => ({ rows: [] })),
        { execute },
      ),
      DEALS_HUB_ENABLED: "true",
    };
    const response = await fetchKitSeo(new Request(`${APP_URL}${path}`), env);
    expect(response?.status).toBe(200);
    const xml = await response?.text();
    expect(xml).toContain(`<loc>${APP_URL}/deals</loc>`);
    expect(xml).toContain(`<loc>${APP_URL}/join</loc>`);
    expect(xml).not.toContain("?store=");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("omits Steam when the public listing drops its ended sale", async () => {
    const execute = vi.fn(async () => [steamOffer]);
    const env = {
      ...harness([]).env,
      ADMIN_DB: Object.assign(
        drizzle(async () => ({ rows: [] })),
        { execute },
      ),
      DEALS_HUB_ENABLED: "true",
      GDA_ENABLED: "true",
      GDA_API_URL: "https://gda.example.test",
      GDA_API_KEY: "fixture-key",
    };
    const defaultFetch = fetch;
    const gdaFetch = vi.fn(async (_url: string) =>
      Response.json({
        store: "steam",
        region: "us",
        items: [
          {
            store: "steam",
            productId: "400",
            prices: [
              {
                region: "us",
                status: "priced",
                checkedAt: steamOffer.observed_at,
                price: { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 2499 },
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", gdaFetch);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(steamOffer.observed_at));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const url = `${APP_URL}${path}`;
      const head = await fetchKitSeo(new Request(url, { method: "HEAD" }), env);
      expect(head?.status).toBe(200);
      expect(await head?.text()).toBe("");
      expect(execute).not.toHaveBeenCalled();
      expect(gdaFetch).not.toHaveBeenCalled();

      const response = await fetchKitSeo(new Request(url), env);
      expect(response?.status).toBe(200);
      const xml = await response?.text();
      expect(xml).toContain(`<loc>${APP_URL}/deals</loc>`);
      expect(xml).not.toContain("?store=steam");
      expect(gdaFetch.mock.calls).toEqual([
        ["https://gda.example.test/v1/prices/steam?ids=400&region=us", expect.any(Object)],
      ]);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: "gda_sitemap_read", deals: { ended: 1 } }),
      );
    } finally {
      info.mockRestore();
      now.mockRestore();
      vi.stubGlobal("fetch", defaultFetch);
    }
  });

  it("lists /games and its non-empty collection pages only behind the collections flag", async () => {
    const dialect = new PgDialect();
    // A live catalog with no free offer. The `free` probe returns no match.
    let empty = ({ sql, params }: { sql: string; params: unknown[] }) => {
      const max = /d\.price_minor <= \$(\d+)/.exec(sql)?.[1];
      return max !== undefined && params[Number(max) - 1] === 0;
    };
    const probe = vi.fn(async (statement: { sql: string; params: unknown[] }) =>
      empty(statement) ? [] : [{ "?column?": 1 }],
    );
    const execute = vi.fn(async (q: SQL) => {
      const statement = dialect.sqlToQuery(q);
      if (statement.sql.includes("FROM games game")) return probe(statement);
      if (statement.sql.includes("SELECT slug FROM games")) return [{ slug: "game-night" }];
      return [];
    });
    const db = Object.assign(
      drizzle(async () => ({ rows: [] })),
      { execute },
    );
    const flags = {
      IGDB_GAMES_ENABLED: "true",
      GAMES_INDEX_ENABLED: "true",
      GAMES_FILTERS_ENABLED: "true",
      GAMES_COLLECTIONS_ENABLED: "true",
    };
    const xmlFor = async (extra: Record<string, string>) => {
      const env = { ...harness([]).env, ADMIN_DB: db, ...flags, ...extra };
      expect(await (await app.request(path, {}, env)).text()).not.toContain("preset=");
      const response = await fetchKitSeo(new Request(`${APP_URL}${path}`), env);
      expect(response?.status).toBe(200);
      return response?.text();
    };
    const withDeals = await xmlFor({ DEALS_HUB_ENABLED: "true" });
    expect(withDeals).toContain(`<loc>${APP_URL}/games</loc>`);
    for (const preset of ["new", "upcoming", "under-5", "under-10", "acclaimed"]) {
      expect(withDeals).toContain(`<loc>${APP_URL}/games?preset=${preset}</loc>`);
    }
    expect(withDeals).not.toMatch(/preset=(?:free|popular)/);
    expect(probe).toHaveBeenCalledTimes(7);
    for (const [{ sql }] of probe.mock.calls) {
      expect(sql.trim()).toMatch(/^SELECT 1 FROM games game[\s\S]*\bLIMIT 1$/);
      expect(sql).toContain("allowlisted AND fetched_at IS NOT NULL");
      expect(sql).not.toMatch(/ORDER BY|GROUP BY|OFFSET|cover_url|game_member_stats/i);
    }
    probe.mockClear();
    const noDeals = await xmlFor({ DEALS_HUB_ENABLED: "false" });
    expect(noDeals).toContain(`<loc>${APP_URL}/games?preset=acclaimed</loc>`);
    expect(noDeals).not.toMatch(/preset=(?:free|under-)/);
    expect(probe).toHaveBeenCalledTimes(4);
    expect(probe.mock.calls.some(([{ sql }]) => sql.includes("game_deals"))).toBe(false);
    probe.mockClear();
    for (const off of [
      "GAMES_COLLECTIONS_ENABLED",
      "GAMES_FILTERS_ENABLED",
      "GAMES_INDEX_ENABLED",
    ]) {
      const xml = await xmlFor({ DEALS_HUB_ENABLED: "true", [off]: "false" });
      expect(xml).not.toMatch(/\/games(?:<|\?preset)/);
    }
    expect(probe).not.toHaveBeenCalled();
    empty = () => true;
    expect(await xmlFor({ DEALS_HUB_ENABLED: "true" })).not.toMatch(/\/games(?:<|\?preset)/);
    execute.mockRejectedValue(new Error("read failed"));
    expect(await xmlFor({ DEALS_HUB_ENABLED: "true" })).not.toMatch(/\/games(?:<|\?preset)/);
  });

  it("lists non-empty genre pages with one published-catalog read when collections are on", async () => {
    const dialect = new PgDialect();
    const genreRead = vi.fn(async (_query: { sql: string; params: unknown[] }) => [
      { genre: "Role-playing (RPG)" },
      { genre: "Card & Board Game" },
      { genre: "Role-playing (RPG)" },
      { genre: "Unlisted" },
    ]);
    const execute = async (q: SQL) => {
      const query = dialect.sqlToQuery(q);
      return query.sql.includes("unnest(games.genres)")
        ? await genreRead(query)
        : [{ slug: "game-night", name: "Game Night", cover_url: null, genres: [], platforms: [] }];
    };
    const db = Object.assign(
      drizzle(async () => ({ rows: [] })),
      { execute },
    );
    const flags = {
      IGDB_GAMES_ENABLED: "true",
      GAMES_INDEX_ENABLED: "true",
      GAMES_FILTERS_ENABLED: "true",
      GAMES_COLLECTIONS_ENABLED: "true",
    };
    const env = { ...harness([]).env, ADMIN_DB: db, ...flags };
    const request = new Request(`${APP_URL}${path}`);

    expect(await (await app.request(path, {}, env)).text()).not.toContain("?genre=");
    for (const flag of Object.keys(flags)) {
      const disabled = await fetchKitSeo(request, { ...env, [flag]: "false" });
      expect(await disabled?.text()).not.toContain("?genre=");
    }
    expect(
      await (await fetchKitSeo(new Request(`${request.url}?catalog=1`), env))?.text(),
    ).not.toContain("?genre=");
    expect(genreRead).not.toHaveBeenCalled();

    const response = await fetchKitSeo(request, env);
    expect(response?.status).toBe(200);
    const xml = await response?.text();
    expect(xml?.match(/<loc>[^<]+\?genre=[^<]+<\/loc>/g)).toEqual([
      `<loc>${APP_URL}/games?genre=Card+%26+Board+Game</loc>`,
      `<loc>${APP_URL}/games?genre=Role-playing+%28RPG%29</loc>`,
    ]);
    expect(genreRead).toHaveBeenCalledTimes(1);
    const query = genreRead.mock.calls[0]?.[0];
    expect(query?.params).toEqual(Object.keys(GAMES_GENRE_PAGES));
    expect(query?.sql).toContain("WHERE allowlisted AND fetched_at IS NOT NULL AND tag.genre IN (");
    expect(query?.sql).not.toMatch(/\b(?:LIMIT|OFFSET)\b/i);

    genreRead.mockRejectedValueOnce(new Error("genre read failed"));
    const degraded = await fetchKitSeo(request, env);
    expect(degraded?.status).toBe(200);
    const degradedXml = await degraded?.text();
    expect(degradedXml).toContain("/games?preset=acclaimed");
    expect(degradedXml).toContain("/games/game-night");
    expect(degradedXml).not.toContain("?genre=");
  });

  it("advertises a catalog index that continues beyond the flat sitemap's first page", async () => {
    const dialect = new PgDialect();
    const slugs = Array.from({ length: 4001 }, (_, i) => `game-${String(i + 1).padStart(4, "0")}`);
    const execute = vi.fn(async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement);
      if (sql.includes("count(*)")) return [{ total: slugs.length }];
      expect(sql.replace(/\s+/g, " ").trim()).toBe(
        "SELECT slug FROM games WHERE allowlisted AND fetched_at IS NOT NULL ORDER BY slug LIMIT $1 OFFSET $2",
      );
      const [limit, offset] = params;
      if (typeof limit !== "number" || typeof offset !== "number") {
        throw new Error("Expected numeric sitemap limit and offset parameters");
      }
      return slugs.slice(offset, offset + limit).map((slug) => ({ slug }));
    });
    const db = Object.assign(
      drizzle(async () => ({ rows: [] })),
      { execute },
    );
    const env = {
      ...harness([]).env,
      ADMIN_DB: db,
      DEALS_HUB_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
    };
    const get = (path: string) => {
      const request = new Request(`${APP_URL}${path}`);
      const id = new URL(request.url).pathname;
      return dispatchHookRequest(
        { request, url: new URL(request.url), route: { id }, locals: {} },
        {
          appUrl: APP_URL,
          apiFamilies: [{ flag: "true", routes: KIT_SEO_ROUTES }],
          resolve: async (event) => {
            const response = await fetchKitSeo(event.request, env);
            if (!response) throw new Error("Unmapped catalog sitemap");
            return response;
          },
          honoFetch: () => {
            throw new Error("Catalog sitemap must resolve in Kit");
          },
        },
      );
    };
    const robots = await get("/robots.txt");
    expect(await robots?.text()).toContain(`Sitemap: ${APP_URL}/sitemap_index.xml?catalog=index`);
    const index = await get("/sitemap_index.xml?catalog=index");
    expect(index?.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const xml = await index?.text();
    expect(xml).toContain("<sitemapindex");
    const locations = (body: string) => [...body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locations(xml ?? "")).toEqual(
      [1, 2, 3, 4, 5].map((page) => `${APP_URL}${path}?catalog=${page}`),
    );
    for (const [page, start, end] of [
      [1, 0, 1000],
      [4, 3000, 4000],
      [5, 4000, 4001],
    ]) {
      const child = await get(`${path}?catalog=${page}`);
      expect(child?.status).toBe(200);
      expect(child?.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(locations((await child?.text()) ?? "")).toEqual(
        slugs.slice(start, end).map((slug) => `${APP_URL}/games/${slug}`),
      );
    }
    const empty = await get(`${path}?catalog=6`);
    expect(empty?.status).toBe(404);
    expect(empty?.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(empty?.headers.get("cache-control")).toBe("no-store");
    expect(execute.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).params)).toEqual([
      [],
      [1000, 0],
      [1000, 3000],
      [1000, 4000],
      [1000, 5000],
    ]);
  });

  it("refuses an exhausted budget before acquiring either sitemap query", async () => {
    const throttle = withThrottleTx((async (strings: TemplateStringsArray) =>
      strings.join("").includes("SELECT count(*)") ? [{ n: 60, wait: 17 }] : []) as Sql);
    const acquire = vi.fn(() => undefined);
    const env: EnvWithThrottle = {
      ...harness([]).env,
      DEALS_HUB_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
      THROTTLE_STORE: async () => throttle,
    };
    Object.defineProperty(env, "ADMIN_DB", { get: acquire });

    const response = await fetchKitSeo(
      new Request(`${APP_URL}${path}`, { headers: { accept: "application/json" } }),
      env,
      "0123456789abcdef",
    );
    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("17");
    expect(await response?.json()).toMatchObject({
      code: "rate_limited",
      request_id: "0123456789abcdef",
      retry_after: 17,
    });
    expect(acquire).not.toHaveBeenCalled();
  });
});

// SitemapTest.php:6 — the static leaves ship as XML with the right content
// type; auth-gated and machine URLs never appear.
describe("sitemap static leaves (SitemapTest.php:6)", () => {
  it("advertises home, join, events.index and the leaves as XML", async () => {
    const res = await harness([]).request("/sitemap_index.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml; charset=UTF-8");
    const xml = await res.text();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    for (const loc of [
      `${APP_URL}/`,
      `${APP_URL}/join`,
      `${APP_URL}/events`,
      `${APP_URL}/about`,
      `${APP_URL}/faq`,
      `${APP_URL}/rules`,
      `${APP_URL}/privacy`,
    ]) {
      expect(xml, loc).toContain(`<loc>${loc}</loc>`);
    }
    for (const banned of ["/profile", "/members/", "/events.json", "/auth/", "/admin"]) {
      expect(xml, banned).not.toContain(banned);
    }
  });

  it("pins changefreq/priority per entry, matching the legacy sitemap", async () => {
    const xml = await (await harness([]).request("/sitemap_index.xml")).text();
    const entry = (loc: string, changefreq: string, priority: string) => {
      const block = new RegExp(
        `<url>\\s*<loc>${loc.replace(/[./]/g, (c) => `\\${c}`)}</loc>[\\s\\S]*?</url>`,
        "m",
      ).exec(xml);
      expect(block, loc).not.toBeNull();
      expect(block![0]).toContain(`<changefreq>${changefreq}</changefreq>`);
      expect(block![0]).toContain(`<priority>${priority}</priority>`);
    };
    entry(`${APP_URL}/`, "weekly", "1.0");
    entry(`${APP_URL}/join`, "monthly", "0.9");
    entry(`${APP_URL}/events`, "daily", "0.8");
    for (const leaf of ["about", "faq", "rules", "privacy"]) {
      entry(`${APP_URL}/${leaf}`, "monthly", "0.7");
    }
    // No past archive, no feeds: the crawl set is index pages + published events.
    expect(xml).not.toContain("/events/past");
    expect(xml).not.toContain("/events.rss");
  });

  // SitemapTest.php:75 — with no events the sitemap is still valid XML with
  // the static leaves.
  it("serves a valid sitemap with no events", async () => {
    const xml = await (await harness([]).request("/sitemap_index.xml")).text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    for (const loc of [`${APP_URL}/`, `${APP_URL}/join`, `${APP_URL}/events`]) {
      expect(locs).toContain(loc);
    }
    expect(xml.match(/<url>/g)).toHaveLength(locs.length);
  });
});

// SitemapTest.php:21 — published events are advertised with lastmod; drafts,
// cancelled and past rows stay out; every loc is same-host.
describe("sitemap published events (SitemapTest.php:21)", () => {
  const UPDATED = new Date("2026-09-01T00:00:00Z");
  const live = eventRow({ id: 11, title: "Live night", updatedAt: UPDATED });
  const draft = eventRow({ id: 12, title: "Draft night", status: "draft" });
  const cancelled = eventRow({ id: 13, title: "Gone night", status: "cancelled" });
  const past = eventRow({ id: 14, title: "Old night", status: "past" });

  it("lists the published event once with lastmod = updated_at", async () => {
    const rows = [live, draft, cancelled, past];
    const xml = await (await harness(rows).request("/sitemap_index.xml")).text();
    const loc = `${APP_URL}/e/${live.eventKey}`;
    expect(xml.match(new RegExp(`<loc>${loc}</loc>`, "g"))).toHaveLength(1);
    expect(xml).toContain(`<lastmod>${UPDATED.toISOString()}</lastmod>`);
    const matches = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)]
      .map((m) => m[1])
      .filter((block) => (block ?? "").includes(`<loc>${loc}</loc>`));
    expect(matches).toHaveLength(1);
    expect(matches[0]).toContain("<changefreq>weekly</changefreq>");
    expect(matches[0]).toContain("<priority>0.6</priority>");
  });

  it("keeps drafts, cancelled and past events out of the index", async () => {
    const xml = await (
      await harness([live, draft, cancelled, past]).request("/sitemap_index.xml")
    ).text();
    expect(xml).toContain(`<loc>${APP_URL}/e/${live.eventKey}</loc>`);
    for (const hidden of [draft, cancelled, past]) {
      expect(xml, hidden.eventKey).not.toContain(`/e/${hidden.eventKey}`);
    }
  });

  it("leaks no gated, API or wrong-host URLs", async () => {
    const xml = await (
      await harness([live, draft, cancelled, past]).request("/sitemap_index.xml")
    ).text();
    for (const loc of [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!)) {
      expect(loc, "same host").toMatch(new RegExp(`^${APP_URL.replace(/[./]/g, (c) => `\\${c}`)}`));
      for (const banned of ["/profile", "/members/", "/events.json", "/auth/", "/admin"]) {
        expect(loc, banned).not.toContain(banned);
      }
    }
  });
});

// ShareMetaTagsTest.php:28,39 — home and join carry their own canonical plus
// the full OG/Twitter set; exactly one self-pointing canonical each.
describe("share meta home + join (ShareMetaTagsTest.php:28,39,61)", () => {
  const tags = (html: string, canonical: string, title: string, description: string) => {
    for (const needle of [
      `<title>${title}</title>`,
      `<meta name="description" content="${description}"/>`,
      `<link rel="canonical" href="${canonical}"`,
      '<meta property="og:type" content="website"',
      '<meta property="og:site_name" content="Together We Own"',
      `<meta property="og:url" content="${canonical}"`,
      `<meta property="og:title" content="${title}"`,
      `<meta property="og:description" content="${description}"`,
      '<meta name="twitter:card" content="summary_large_image"',
      `<meta name="twitter:title" content="${title}"`,
      `<meta name="twitter:description" content="${description}"`,
    ]) {
      expect(html, needle).toContain(needle);
    }
  };

  it("tags the homepage for sharing", async () => {
    const html = await (await harness([]).request("/")).text();
    tags(html, `${APP_URL}/`, HOME_TITLE, HOME_DESCRIPTION);
    expect(html).toContain(`property="og:image" content="${APP_URL}/og-1200x630.png"`);
    expect(html).toContain('property="og:image:alt" content="Together We Own community logo"');
  });

  it("tags the join page with its own canonical and the funnel intro", async () => {
    const html = await (await harness([]).request("/join")).text();
    tags(html, `${APP_URL}/join`, JOIN_TITLE, JOIN_INTRO);
  });

  it("keeps exactly one canonical per page, pointing at itself", async () => {
    const src = harness([]);
    for (const [path, canonical] of [
      ["/", `${APP_URL}/`],
      ["/join", `${APP_URL}/join`],
    ] as const) {
      const html = await (await src.request(path)).text();
      expect(html.match(/rel="canonical"/g), path).toHaveLength(1);
      expect(html).toContain(`<link rel="canonical" href="${canonical}"`);
    }
  });
});

// ShareMetaTagsTest.php:50,61 — the events index carries its own canonical
// plus the full OG/Twitter set, exactly once and self-pointing.
describe("share meta events index (ShareMetaTagsTest.php:50,61)", () => {
  it("tags the events page for sharing", async () => {
    const res = await harness([eventRow()]).request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`<title>${EVENTS_TITLE}</title>`);
    expect(html).toContain(`<meta name="description" content="${EVENTS_DESCRIPTION}"/>`);
    expect(html).toContain(`<link rel="canonical" href="${APP_URL}/events"`);
    expect(html).toContain(`<meta property="og:url" content="${APP_URL}/events"`);
    expect(html).toContain(`<meta property="og:title" content="${EVENTS_TITLE}"`);
    expect(html).toContain(`<meta property="og:description" content="${EVENTS_DESCRIPTION}"`);
    expect(html).toContain(`<meta name="twitter:title" content="${EVENTS_TITLE}"`);
    expect(html).toContain(`<meta name="twitter:description" content="${EVENTS_DESCRIPTION}"`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
  });
});

// The static leaves ship shareable titles/descriptions through the same
// Layout head: one canonical each, no tag duplication.
describe("share meta static leaves", () => {
  it.each([
    ["/about", "About — Together We Own"],
    ["/faq", "FAQ — Together We Own"],
    ["/rules", "House rules — Together We Own"],
    ["/privacy", "Privacy policy — Together We Own"],
  ])("%s carries its title, one canonical and feed autodiscovery", async (path, title) => {
    const html = await (await harness([]).request(path)).text();
    expect(html).toContain(`<title>${title}</title>`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).toContain(`<link rel="canonical" href="${APP_URL}${path}"`);
    expect(html).toContain(`<meta property="og:title" content="${title}"`);
    expect(html).toContain('type="application/rss+xml"');
  });
});
