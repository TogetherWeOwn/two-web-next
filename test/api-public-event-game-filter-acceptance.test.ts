// route-inventory: GET /api/public/events
// route-inventory: GET /openapi.json
import { createHash } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { events } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { listPublicApiEvents } from "../src/events/reads";
import { __resetApiPublicCacheForTests, retireApiPublicEventCache } from "../src/public-data/cache";
import { PUBLIC_API_EVENT_FIELDS } from "../src/public-data/contracts";
import { getOpenApiDocument } from "../src/public-data/openapi";
import { registerPublicApiRoutes } from "../src/public-data/routes";

const dbBox = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../src/admin/db", () => ({ dbFor: async () => dbBox.db as Db }));
vi.mock("../src/events/routes-shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/events/routes-shared")>()),
  publicReadGuard: async () => null,
}));

const ORIGIN = "https://public-games.example.test";

type EventRow = typeof events.$inferSelect;

function gameRow(n: number, over: Partial<EventRow> = {}): EventRow {
  const start = over.startsAt ?? new Date(Date.UTC(2099, 10, 3 + n, 20));
  const end = over.endsAt ?? new Date(start.getTime() + 2 * 3600_000);
  return {
    id: n,
    icsSequence: 1n,
    eventKey: String(n).padStart(26, "0"),
    title: `Night ${n}`,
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
    syncRevision: 1,
    syncedRevision: 0,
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
    ...over,
  };
}

function defaultRows(): EventRow[] {
  return [
    gameRow(1, { title: "Chess Night Alpha", game: "Chess" }),
    gameRow(2, { title: "Catan Evening", game: "Catan" }),
    gameRow(3, { title: "Chess Night Beta", game: "Chess" }),
    gameRow(4, { title: "Open Social", game: null }),
    gameRow(5, { title: "Catan Marathon", game: "Catan" }),
    gameRow(6, { title: "Chess Night Gamma", game: "Chess" }),
    gameRow(7, { title: "Untitled Mixer", game: "" }),
    gameRow(8, { title: "Draft Chess Night", game: "Chess", status: "draft" }),
  ];
}

function publicGameFixture(rows: EventRow[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const columns = Object.keys(getTableColumns(events)) as (keyof EventRow)[];
  const encode = (row: EventRow) =>
    columns.map((k) => {
      const v = row[k];
      return v instanceof Date ? v.toISOString() : v;
    });
  const normStored = (s: string): string => s.trim().toLowerCase();
  const order = (a: EventRow, b: EventRow): number =>
    a.startsAt.getTime() - b.startsAt.getTime() || a.id - b.id;
  const visible = (sql: string, params: unknown[]): EventRow[] => {
    let out = rows.filter((r) => r.status === "published");
    const wherePart = sql
      .split(/from "events"/i)
      .slice(1)
      .join(' from "events" ');
    if (/"game"/i.test(wherePart)) {
      const gameParam = params.find(
        (p): p is string =>
          typeof p === "string" &&
          p !== "published" &&
          p !== "draft" &&
          !(p.startsWith("%") && p.endsWith("%")) &&
          !/^\d{4}-\d{2}-\d{2}[T ]/.test(p) &&
          !rows.some((row) => row.eventKey === p),
      );
      if (gameParam === undefined) return out;
      const want = gameParam.toLowerCase();
      out = out.filter((r) => r.game !== null && normStored(r.game) === want);
    }
    return out;
  };
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params: [...params] });
    if (sql.includes('from "rsvps"')) return { rows: [] };
    if (/^select count/i.test(sql)) return { rows: [[visible(sql, params).length]] };
    const pool = [...visible(sql, params)].sort(order);
    if (sql.includes("limit")) {
      const hasOffset = sql.includes(" offset ");
      const offset = hasOffset ? Number(params.at(-1)) : 0;
      const limit = Number(params.at(hasOffset ? -2 : -1));
      const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
      const end = Number.isSafeInteger(limit) ? start + limit : pool.length;
      return { rows: pool.slice(start, end).map(encode) };
    }
    return { rows: pool.map(encode) };
  });
  return { db: db as unknown as Db, queries };
}

function routeHarness(rows: EventRow[] = defaultRows()) {
  const fx = publicGameFixture(rows);
  dbBox.db = fx.db;
  const app = new Hono<{ Bindings: Env }>();
  registerPublicApiRoutes(app);
  const env = { APP_URL: ORIGIN } as Env;
  return {
    ...fx,
    get: (query = "", headers?: HeadersInit) =>
      app.request(`${ORIGIN}/api/public/events${query}`, { headers }, env),
    openapi: () => app.request(`${ORIGIN}/openapi.json`, {}, env),
  };
}

interface CollectionBody {
  data: { event_key: string; title: string; game: string | null }[];
  page: number;
  limit: number;
  meta: { current_page: number; per_page: number; total: number; last_page: number };
  error?: unknown;
}

const titles = (body: CollectionBody): string[] => body.data.map((d) => d.title);

function chessDto(n: number, title: string, day: number) {
  const date = `2099-11-${String(day).padStart(2, "0")}`;
  return {
    event_key: String(n).padStart(26, "0"),
    title,
    game: "Chess",
    description: null,
    starts_at: `${date}T20:00:00.000Z`,
    ends_at: `${date}T22:00:00.000Z`,
    starts_at_local: `${date} 20:00`,
    ends_at_local: `${date} 22:00`,
    timezone: "UTC",
    location: null,
    capacity: null,
    going_count: 0,
    going_occupancy: 0,
    status: "published",
    rsvp_open: true,
    synced_to_discord: false,
  };
}

const CHESS_TITLES = ["Chess Night Alpha", "Chess Night Beta", "Chess Night Gamma"];

beforeEach(() => {
  __resetApiPublicCacheForTests();
  vi.stubGlobal("fetch", () => {
    throw new Error("Network is forbidden in game-filter acceptance");
  });
});
afterEach(() => {
  __resetApiPublicCacheForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("public events game filter: route contract (offline)", () => {
  it("filters the collection to the exact stored game", async () => {
    const { get } = routeHarness();
    const res = await get("?game=Chess");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CollectionBody;
    expect(body.error).toBeUndefined();
    expect(titles(body)).toEqual(CHESS_TITLES);
    expect(body.meta).toEqual({ current_page: 1, per_page: 20, total: 3, last_page: 1 });
  });

  it("matches case-insensitively", async () => {
    const { get } = routeHarness();
    for (const game of ["cHeSs", "CHESS", "chess"]) {
      const res = await get(`?game=${game}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as CollectionBody;
      expect(titles(body), game).toEqual(CHESS_TITLES);
      expect(body.meta.total, game).toBe(3);
    }
  });

  it("trims surrounding whitespace", async () => {
    const { get } = routeHarness();
    const res = await get("?game=%20%20Chess%20%20");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CollectionBody;
    expect(titles(body)).toEqual(CHESS_TITLES);
    expect(body.meta.total).toBe(3);
  });

  it("serves byte-exact filtered JSON with ETag and 304 replay", async () => {
    const { get } = routeHarness();
    const expected = JSON.stringify({
      data: [
        chessDto(1, "Chess Night Alpha", 4),
        chessDto(3, "Chess Night Beta", 6),
        chessDto(6, "Chess Night Gamma", 9),
      ],
      page: 1,
      limit: 20,
      meta: { current_page: 1, per_page: 20, total: 3, last_page: 1 },
    });
    const etag = `"${createHash("sha1").update(expected).digest("hex")}"`;
    const res = await get("?game=Chess");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("content-type")).toBe("application/json; charset=UTF-8");
    const conditional = await get("?game=Chess", { "if-none-match": etag });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("etag")).toBe(etag);
    expect(await conditional.text()).toBe("");
  });

  it("returns an empty page for an unknown game, never 422, never unfiltered", async () => {
    const { get } = routeHarness();
    const empty = {
      data: [],
      page: 1,
      limit: 20,
      meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
    };
    for (const query of ["?game=Go", "?game=Go&per_page=2&page=99"]) {
      const res = await get(query);
      expect(res.status, query).toBe(200);
      expect((await res.json()) as CollectionBody, query).toEqual(empty);
    }
  });

  it("returns an empty page for a blank game, never 422, never unfiltered", async () => {
    const { get } = routeHarness();
    const empty = {
      data: [],
      page: 1,
      limit: 20,
      meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
    };
    for (const query of ["?game=", "?game=%20%20%20", "?game=&per_page=5&page=3"]) {
      const res = await get(query);
      expect(res.status, query).toBe(200);
      expect((await res.json()) as CollectionBody, query).toEqual(empty);
    }
  });

  it("bounds an oversized game to an empty page, never 422", async () => {
    const { get } = routeHarness();
    const res = await get(`?game=${"C".repeat(2000)}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.length).toBeLessThan(32 * 1024);
    expect(JSON.parse(text) as CollectionBody).toEqual({
      data: [],
      page: 1,
      limit: 20,
      meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
    });
  });

  it("composes the filter with paging and preserves clamp-to-last-page", async () => {
    const { get } = routeHarness();
    const second = (await (await get("?game=Chess&per_page=2&page=2")).json()) as CollectionBody;
    expect(titles(second)).toEqual(["Chess Night Gamma"]);
    expect(second.page).toBe(2);
    expect(second.meta).toEqual({ current_page: 2, per_page: 2, total: 3, last_page: 2 });
    const clamped = (await (await get("?game=Chess&per_page=2&page=99")).json()) as CollectionBody;
    expect(titles(clamped)).toEqual(["Chess Night Gamma"]);
    expect(clamped.page).toBe(2);
    expect(clamped.meta).toEqual({ current_page: 2, per_page: 2, total: 3, last_page: 2 });
  });

  it("composes the filter with the limit alias and per_page precedence", async () => {
    const { get } = routeHarness();
    const aliased = (await (await get("?game=Chess&limit=1")).json()) as CollectionBody;
    expect(aliased.limit).toBe(1);
    expect(titles(aliased)).toEqual(["Chess Night Alpha"]);
    expect(aliased.meta.total).toBe(3);
    const precedence = (await (
      await get("?game=Chess&per_page=1&limit=2")
    ).json()) as CollectionBody;
    expect(precedence.limit).toBe(1);
    expect(precedence.meta.per_page).toBe(1);
    expect(titles(precedence)).toEqual(["Chess Night Alpha"]);
  });

  it("still coerces malformed paging with the filter applied", async () => {
    const { get } = routeHarness();
    for (const query of [
      "?game=Chess&page=garbage&per_page=garbage",
      "?game=Chess&page=0&per_page=999",
      "?game=Chess&page=-4&limit=garbage",
    ]) {
      const res = await get(query);
      expect(res.status, query).toBe(200);
      const body = (await res.json()) as CollectionBody;
      expect(body.page, query).toBe(1);
      expect(body.limit, query).toBe(20);
      expect(titles(body), query).toEqual(CHESS_TITLES);
      expect(body.meta.total, query).toBe(3);
    }
  });

  it("isolates cached games and replays without another read", async () => {
    const h = routeHarness();
    const chess = await (await h.get("?game=Chess")).text();
    const catan = await (await h.get("?game=Catan")).text();
    expect(JSON.parse(chess) as CollectionBody).not.toEqual(JSON.parse(catan) as CollectionBody);
    expect(titles(JSON.parse(catan) as CollectionBody)).toEqual([
      "Catan Evening",
      "Catan Marathon",
    ]);
    const reads = h.queries.length;
    expect(reads).toBeGreaterThan(0);
    expect(await (await h.get("?game=Chess")).text()).toBe(chess);
    expect(h.queries.length).toBe(reads);
  });

  it("never replays one game's clamped page for another game", async () => {
    const { get } = routeHarness();
    const chess = (await (await get("?game=Chess&per_page=2&page=99")).json()) as CollectionBody;
    expect(titles(chess)).toEqual(["Chess Night Gamma"]);
    expect(chess.page).toBe(2);
    expect(chess.meta.total).toBe(3);
    const catan = (await (await get("?game=Catan&per_page=2&page=99")).json()) as CollectionBody;
    expect(titles(catan)).toEqual(["Catan Evening", "Catan Marathon"]);
    expect(catan.page).toBe(1);
    expect(catan.meta.total).toBe(2);
  });

  it("ignores unknown query params without executing them", async () => {
    const { get } = routeHarness();
    const plain = await (await get("?game=Chess")).text();
    const extra = await (await get("?game=Chess&foo=bar&order=desc--x&select=*")).text();
    expect(extra).toBe(plain);
    const body = JSON.parse(plain) as CollectionBody;
    expect(titles(body)).toEqual(CHESS_TITLES);
    expect(body.error).toBeUndefined();
  });

  it.each(["<script>alert(1)</script>", '"><img src=x onerror=alert(1)>', 'Chess" OR "1"="1'])(
    "never 422s or reflects the hostile game %j",
    async (game) => {
      const { get } = routeHarness();
      const res = await get(`?game=${encodeURIComponent(game)}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text) as CollectionBody).toEqual({
        data: [],
        page: 1,
        limit: 20,
        meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
      });
      expect(text).not.toContain(game);
    },
  );

  it("CONTROL: cookies buy no extra rows and no session is issued", async () => {
    const h = routeHarness();
    const anonymous = await (await h.get("?game=Chess")).text();
    const stray = await (await h.get("?game=Chess", { cookie: "stray=crumb" })).text();
    const sessiony = await (
      await h.get("?game=Chess", { cookie: `__Host-two_session=${"a".repeat(64)}` })
    ).text();
    expect(stray).toBe(anonymous);
    expect(sessiony).toBe(anonymous);
    const res = await h.get("?game=Chess");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(h.queries.every((q) => !q.sql.toLowerCase().includes("session"))).toBe(true);
  });

  it("CONTROL: an absent game keeps the unfiltered contract byte-identical", async () => {
    const { get } = routeHarness();
    const res = await get("");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CollectionBody;
    expect(titles(body)).toEqual([
      "Chess Night Alpha",
      "Catan Evening",
      "Chess Night Beta",
      "Open Social",
      "Catan Marathon",
      "Chess Night Gamma",
      "Untitled Mixer",
    ]);
    expect(body.meta).toEqual({ current_page: 1, per_page: 20, total: 7, last_page: 1 });
  });

  it("CONTROL: the filtered envelope stays byte-compatible", async () => {
    const { get } = routeHarness();
    const res = await get("?game=Chess");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CollectionBody & {
      meta: Record<string, unknown>;
      data: Record<string, unknown>[];
    };
    expect(Object.keys(body)).toEqual(["data", "page", "limit", "meta"]);
    expect(Object.keys(body.meta)).toEqual(["current_page", "per_page", "total", "last_page"]);
    expect(body.data.length).toBeGreaterThan(0);
    for (const row of body.data) expect(Object.keys(row)).toEqual([...PUBLIC_API_EVENT_FIELDS]);
  });

  it("CONTROL: mutation retirement still covers filtered entries", async () => {
    const h = routeHarness();
    const first = await (await h.get("?game=Chess")).text();
    h.queries.length = 0;
    retireApiPublicEventCache();
    expect(await (await h.get("?game=Chess")).text()).toBe(first);
    expect(h.queries.length).toBeGreaterThan(0);
  });
});

interface QueryParam {
  name: string;
  in: string;
  required?: boolean;
  schema: { type?: string };
  description?: string;
}

describe("public events game filter: OpenAPI parity (offline)", () => {
  it("documents the game parameter on /api/public/events", () => {
    const parameters = getOpenApiDocument(ORIGIN).paths["/api/public/events"].get
      .parameters as unknown as QueryParam[];
    const game = parameters.find((p) => p.name === "game");
    expect(game, "OpenAPI must document the game parameter").toBeDefined();
    expect(game!.in).toBe("query");
    expect(game!.required ?? false).toBe(false);
    expect(game!.schema.type).toBe("string");
    const description = (game!.description ?? "").toLowerCase();
    expect(description).toContain("case-insensitive");
    expect(description).toContain("empty");
    expect(description).toContain("422");
  });

  it("serves the game parameter from /openapi.json as the single source of truth", async () => {
    const { openapi } = routeHarness();
    const res = await openapi();
    expect(res.status).toBe(200);
    const served = (await res.json()) as unknown as {
      paths: Record<string, { get: { parameters?: QueryParam[] } }>;
    };
    const servedParams = served.paths["/api/public/events"]?.get.parameters ?? [];
    const moduleParams = getOpenApiDocument(ORIGIN).paths["/api/public/events"].get
      .parameters as unknown as QueryParam[];
    expect(servedParams).toEqual(moduleParams);
    expect(servedParams.some((p) => p.name === "game")).toBe(true);
  });

  it("CONTROL: version stays 1.0.0 and paging params are unchanged", () => {
    const doc = getOpenApiDocument(ORIGIN);
    expect(doc.info.version).toBe("1.0.0");
    const names = (doc.paths["/api/public/events"].get.parameters as unknown as QueryParam[]).map(
      (p) => p.name,
    );
    expect(names).toContain("page");
    expect(names).toContain("per_page");
    expect(names).toContain("limit");
  });
});

type PublicListOpts = Parameters<typeof listPublicApiEvents>[1];

const withGame = (game: string, limit = 20, offset = 0): PublicListOpts =>
  ({ limit, offset, game }) as PublicListOpts;

describe("public events game filter: reader contract (offline)", () => {
  it("filters to the exact stored game, excluding null and blank games", async () => {
    const { db } = publicGameFixture(defaultRows());
    const listed = await listPublicApiEvents(db, withGame("Chess"));
    expect(listed.rows.map((r) => r.title)).toEqual(CHESS_TITLES);
    expect(listed.total).toBe(3);
    expect(listed.page).toBe(1);
  });

  it("matches case-insensitively on clean input", async () => {
    const { db } = publicGameFixture(defaultRows());
    for (const game of ["cHeSs", "CHESS"]) {
      const listed = await listPublicApiEvents(db, withGame(game));
      expect(
        listed.rows.map((r) => r.title),
        game,
      ).toEqual(CHESS_TITLES);
      expect(listed.total, game).toBe(3);
    }
  });

  it("returns an empty page for an unknown game", async () => {
    const { db } = publicGameFixture(defaultRows());
    const listed = await listPublicApiEvents(db, withGame("Go"));
    expect(listed.rows).toEqual([]);
    expect(listed.total).toBe(0);
    expect(listed.page).toBe(1);
  });

  it("filters in a single bounded page statement carrying the game predicate", async () => {
    const { db, queries } = publicGameFixture(defaultRows());
    const listed = await listPublicApiEvents(db, withGame("Chess"));
    expect(listed.total).toBe(3);
    const eventReads = queries.filter((q) => q.sql.includes('from "events"'));
    const counts = eventReads.filter((q) => /^select count/i.test(q.sql));
    const pages = eventReads.filter((q) => !/^select count/i.test(q.sql));
    expect(counts).toHaveLength(1);
    expect(pages).toHaveLength(1);
    expect(counts[0]!.sql).toContain('"game"');
    expect(pages[0]!.sql).toContain('"game"');
    expect(pages[0]!.sql).toContain("limit");
    const aggregates = queries.filter((q) => q.sql.includes('from "rsvps"'));
    expect(aggregates).toHaveLength(2);
  });

  it("CONTROL: unfiltered paging math is unchanged", async () => {
    const { db } = publicGameFixture(defaultRows());
    const listed = await listPublicApiEvents(db, { limit: 2, offset: 2 });
    expect(listed.rows.map((r) => r.title)).toEqual(["Chess Night Beta", "Open Social"]);
    expect(listed.total).toBe(7);
    expect(listed.page).toBe(2);
  });

  it("CONTROL: an empty collection issues no aggregate reads", async () => {
    const { db, queries } = publicGameFixture([]);
    const listed = await listPublicApiEvents(db, { limit: 20, offset: 0 });
    expect(listed.rows).toEqual([]);
    expect(listed.total).toBe(0);
    expect(listed.page).toBe(1);
    expect(queries.filter((q) => q.sql.includes('from "rsvps"'))).toHaveLength(0);
  });
});
