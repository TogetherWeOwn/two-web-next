// route-inventory: GET /events
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import { document, tag, testId, text } from "./helpers/schedule-search-context-acceptance";
import type { Db } from "../src/db/index";
import { events } from "../src/db/admin-schema";
import type { Env } from "../src/env";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import type { DiscordEventsSource } from "../src/events/discord-transients-types";
import { loadEventsPage } from "../src/kit-events";
import { renderEventsHtml } from "./helpers/kit-events-html";
import {
  EVENTS_CALENDAR_GRID_TESTID,
  EVENTS_LIST_TESTID,
  EVENTS_PAGER_NEXT_TESTID,
  EVENTS_PAGER_PREV_TESTID,
  EVENTS_PAGER_TESTID,
  EVENTS_SEARCH_STATUS_TESTID,
  EVENTS_SEARCH_TESTID,
  EVENTS_VIEW_CALENDAR_TESTID,
  EVENTS_VIEW_LIST_TESTID,
  EVENT_CARD_TESTID,
  eventsSearchHitCopy,
  eventsSearchMissCopy,
} from "../src/islands/contracts";

const APP_URL = "https://schedule.example.test";
const INVITE = "https://discord.gg/example";

const GAME_FILTER_TESTID = "events-game-filter";
const GAME_PARAM = "game";
const ALL_GAMES_LABEL = "All games";

const baseEnv = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: INVITE,
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
} as unknown as Env;

let eventSeq = 0;
function eventRow(over: Partial<typeof events.$inferSelect> = {}): typeof events.$inferSelect {
  const n = ++eventSeq;
  const start = over.startsAt ?? new Date(Date.UTC(2099, 6, 15, 20));
  const end = over.endsAt ?? new Date(start.getTime() + 7200_000);
  return {
    id: n,
    icsSequence: 1n,
    eventKey: `01G${String(n).padStart(23, "0")}`,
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

function discordSource(
  rows: Awaited<ReturnType<DiscordEventsSource["upcoming"]>> = [],
  failed = false,
): DiscordEventsSource {
  return { upcoming: async () => rows, lastReadFailed: () => failed };
}

const norm = (s: string): string => s.trim().toLowerCase();

function gameScheduleFixture(args: {
  upcoming?: (typeof events.$inferSelect)[];
  monthRows?: (typeof events.$inferSelect)[];
  past?: (typeof events.$inferSelect)[];
  source?: DiscordEventsSource;
}) {
  const upcoming = args.upcoming ?? [];
  const monthRows = args.monthRows ?? [];
  const past = args.past ?? [];
  const source = args.source ?? discordSource();
  const queries: { sql: string; params: unknown[] }[] = [];
  const columns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
  const encode = (row: typeof events.$inferSelect) =>
    columns.map((k) => {
      const v = row[k];
      return v instanceof Date ? v.toISOString() : v;
    });
  const applyFilters = (
    rows: (typeof events.$inferSelect)[],
    sql: string,
    params: unknown[],
  ): (typeof events.$inferSelect)[] => {
    let out = rows;
    const qBound = params.find(
      (p): p is string => typeof p === "string" && p.startsWith("%") && p.endsWith("%"),
    );
    if (qBound) {
      const term = qBound.slice(1, -1).replace(/\\(.)/g, "$1").toLowerCase();
      out = out.filter(
        (r) =>
          r.title.toLowerCase().includes(term) ||
          (r.description ?? "").toLowerCase().includes(term),
      );
    }
    const wherePart = sql
      .split(/from "events"/i)
      .slice(1)
      .join(' from "events" ');
    if (/"game"/i.test(wherePart)) {
      const gameParam = params.find(
        (p): p is string =>
          typeof p === "string" &&
          !(p.startsWith("%") && p.endsWith("%")) &&
          !/^\d{4}-\d{2}-\d{2}[T ]/.test(p) &&
          !rows.some((row) => row.eventKey === p),
      );
      if (typeof gameParam === "string") {
        const want = norm(gameParam);
        out = out.filter((r) => r.game !== null && norm(r.game) === want);
      }
    }
    return out;
  };
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params: [...params] });
    if (sql.includes('from "rsvps"')) return { rows: [] };
    if (sql.startsWith('select "discord_event_id" from "events"')) {
      return {
        rows: [...upcoming, ...past]
          .filter((r) => params.includes(r.discordEventId))
          .map((r) => [r.discordEventId]),
      };
    }
    if (/select\s+distinct/i.test(sql) && /game/i.test(sql)) {
      const games = [
        ...new Set(
          [...upcoming, ...monthRows, ...past]
            .filter((r) => r.status === "published" && r.game !== null && r.game.trim() !== "")
            .map((r) => r.game!.trim()),
        ),
      ].sort((a, b) => a.localeCompare(b));
      const hasLimit = sql.includes("limit");
      const limit = hasLimit ? Number(params.at(-1)) : games.length;
      const bounded = Number.isSafeInteger(limit) ? games.slice(0, Math.max(0, limit)) : games;
      return { rows: bounded.map((g) => [g]) };
    }
    if (sql.includes('"starts_at" < $')) {
      const filtered = applyFilters(monthRows, sql, params);
      const hasLimit = sql.includes("limit");
      const limit = hasLimit ? Number(params.at(-1)) : filtered.length;
      const bounded = Number.isSafeInteger(limit) ? filtered.slice(0, limit) : filtered;
      return { rows: bounded.map(encode) };
    }
    let rows = /"ends_at" </.test(sql) ? past : upcoming;
    rows = applyFilters(rows, sql, params);
    if (/"event_key" = \$/.test(sql)) {
      rows = rows.filter((row) => params.includes(row.eventKey));
    }
    if (/^select count/i.test(sql) && sql.includes('(select "starts_at"')) {
      const idParam = /"id" = \$(\d+)/.exec(sql);
      const anchor = upcoming.find((row) => row.id === params[Number(idParam?.[1]) - 1]);
      if (!anchor) throw new Error("Rank fixture requires a stored anchor id");
      rows = rows.filter(
        (row) =>
          row.startsAt < anchor.startsAt ||
          (row.startsAt.getTime() === anchor.startsAt.getTime() && row.id < anchor.id),
      );
    }
    if (/^select count/i.test(sql)) return { rows: [[rows.length]] };
    if (sql.includes("limit")) {
      const hasOffset = sql.includes(" offset ");
      const offset = hasOffset ? Number(params.at(-1)) : 0;
      const limit = Number(params.at(hasOffset ? -2 : -1));
      const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
      const end = Number.isSafeInteger(limit) ? start + limit : rows.length;
      rows = rows.slice(start, end);
    }
    return { rows: rows.map(encode) };
  });
  Object.assign(db, {
    transaction: async (fn: (tx: Db) => Promise<void>) =>
      fn({ execute: async () => {} } as unknown as Db),
  });
  const adminDb = db as unknown as Db;
  const env = {
    ...baseEnv,
    ADMIN_DB: adminDb,
    DISCORD_EVENTS: source,
  } as unknown as Env;
  return {
    db: adminDb,
    env,
    queries,
    source,
    request: (path: string, init?: RequestInit) => app.request(path, init, env),
  };
}

function selectFor(html: string): string | null {
  return (
    new RegExp(
      `<select\\b[^>]*data-testid="${GAME_FILTER_TESTID}"[^>]*>([\\s\\S]*?)</select>`,
    ).exec(html)?.[0] ?? null
  );
}

function optionsOf(selectHtml: string): { value: string; label: string; selected: boolean }[] {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#x27;": "'",
  };
  return [...selectHtml.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)].map((m) => {
    const attrs = m[1] ?? "";
    const value = /value="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const label = (m[2] ?? "")
      .replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => entities[entity] ?? entity)
      .trim();
    return { value, label, selected: /\bselected\b/.test(attrs) };
  });
}

function cardTitleTexts(html: string): string[] {
  return testId(document(html), EVENT_CARD_TESTID).map((card) =>
    text(tag(tag(card, "h3")[0]!, "a")[0]!),
  );
}

function statusInner(html: string, testid: string): string | null {
  return (
    new RegExp(`<p\\b[^>]*data-testid="${testid}"[^>]*>([\\s\\S]*?)</p>`).exec(html)?.[1] ?? null
  );
}

function hrefFor(html: string, testid: string): string | null {
  const tag = new RegExp(`<a\\b[^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0];
  const href = tag && /href="([^"]+)"/.exec(tag)?.[1];
  return href ? href.replaceAll("&amp;", "&") : null;
}

function gameParamOf(href: string | null): string | null {
  if (!href) return null;
  try {
    return new URL(href, APP_URL).searchParams.get(GAME_PARAM);
  } catch {
    return null;
  }
}

const distinctQueries = (queries: { sql: string; params: unknown[] }[]) =>
  queries.filter((q) => /select\s+distinct/i.test(q.sql) && /game/i.test(q.sql));

const upcomingQueries = (queries: { sql: string; params: unknown[] }[]) =>
  queries.filter(
    (q) =>
      /from "events"/i.test(q.sql) &&
      !q.sql.includes('from "rsvps"') &&
      !q.sql.startsWith('select "discord_event_id"') &&
      !/select\s+distinct/i.test(q.sql) &&
      !/"ends_at" </.test(q.sql) &&
      !/"starts_at" < \$/.test(q.sql),
  );

const bindsGame = (query: { sql: string; params: unknown[] }, game: string): boolean =>
  query.params.some(
    (p): p is string =>
      typeof p === "string" && !(p.startsWith("%") && p.endsWith("%")) && norm(p) === norm(game),
  );

beforeEach(() => __resetAnonEventCacheForTests());

function chessGoFixture() {
  const chessAlpha = eventRow({
    title: "Chess Night Alpha",
    game: "Chess",
    startsAt: new Date("2099-07-10T19:00:00Z"),
    endsAt: new Date("2099-07-10T21:00:00Z"),
  });
  const chessBeta = eventRow({
    title: "Chess Night Beta",
    game: "Chess",
    startsAt: new Date("2099-07-11T19:00:00Z"),
    endsAt: new Date("2099-07-11T21:00:00Z"),
  });
  const goGamma = eventRow({
    title: "Go Night Gamma",
    game: "Go",
    startsAt: new Date("2099-07-12T19:00:00Z"),
    endsAt: new Date("2099-07-12T21:00:00Z"),
  });
  const draft = eventRow({
    title: "Draft Chess Summit",
    game: "DraftGame",
    status: "draft",
    startsAt: new Date("2099-07-13T19:00:00Z"),
    endsAt: new Date("2099-07-13T21:00:00Z"),
  });
  return { chessAlpha, chessBeta, goGamma, draft };
}

describe("Hono list: game select", () => {
  it("renders All + published games over the unfiltered list, drafts excluded", async () => {
    const { chessAlpha, chessBeta, goGamma, draft } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, chessBeta, goGamma, draft] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`data-testid="${EVENTS_LIST_TESTID}"`);
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Go Night Gamma");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(select!).toContain('name="game"');
    const options = optionsOf(select!);
    const labels = options.map((o) => o.label);
    expect(labels).toContain(ALL_GAMES_LABEL);
    expect(labels.map((l) => norm(l))).toContain("chess");
    expect(labels.map((l) => norm(l))).toContain("go");
    expect(labels.map((l) => norm(l))).not.toContain("draftgame");
    const selected = options.filter((o) => o.selected);
    expect(selected.map((o) => o.label)).toEqual([ALL_GAMES_LABEL]);
    expect(html).toContain(`data-testid="${EVENTS_SEARCH_TESTID}"`);
    expect(html).toContain('<form method="get" action="/events"');
  });

  it("renders the same select on the calendar view", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma], monthRows: [chessAlpha] });
    const res = await src.request("/events?view=calendar&month=2099-07");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(select!).toContain('name="game"');
    const options = optionsOf(select!);
    expect(options.map((o) => o.label)).toContain(ALL_GAMES_LABEL);
    expect(options.map((o) => norm(o.label))).toContain("chess");
    expect(options.filter((o) => o.selected).map((o) => o.label)).toEqual([ALL_GAMES_LABEL]);
  });
});

describe("Hono list: filtering", () => {
  it("filters to the chosen game with it selected and announced", async () => {
    const { chessAlpha, chessBeta, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, chessBeta, goGamma] });
    const res = await src.request("/events?game=Chess");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Chess Night Beta");
    expect(html).not.toContain("Go Night Gamma");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    const selected = optionsOf(select!).filter((o) => o.selected);
    expect(selected).toHaveLength(1);
    expect(norm(selected[0]!.label)).toBe("chess");
    const status = statusInner(html, EVENTS_SEARCH_STATUS_TESTID);
    expect(status).not.toBeNull();
    expect(status!).toMatch(/chess/i);
  });

  it("matches case-insensitively and trims padding", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    for (const raw of ["chess", "CHESS", "  Chess  "]) {
      const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
      const res = await src.request(`/events?game=${encodeURIComponent(raw)}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html, `game=${JSON.stringify(raw)}`).toContain("Chess Night Alpha");
      expect(html, `game=${JSON.stringify(raw)}`).not.toContain("Go Night Gamma");
      const select = selectFor(html);
      expect(select, `game=${JSON.stringify(raw)}`).not.toBeNull();
    }
  });

  it("matches exactly, not by substring", async () => {
    const chess = eventRow({ title: "Chess Night Exact", game: "Chess" });
    const chess960 = eventRow({ title: "Chess960 Night Exact", game: "Chess960" });
    const src = gameScheduleFixture({ upcoming: [chess, chess960] });
    const res = await src.request("/events?game=Chess");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Chess Night Exact");
    expect(html).not.toContain("Chess960 Night Exact");
  });

  it("intersects with q and announces both in the search-status region", async () => {
    const chessPaged = eventRow({ title: "Paged Chess Meetup", game: "Chess" });
    const goPaged = eventRow({ title: "Paged Go Meetup", game: "Go" });
    const chessOther = eventRow({ title: "Unrelated Chess Meetup", game: "Chess" });
    const src = gameScheduleFixture({ upcoming: [chessPaged, goPaged, chessOther] });
    const res = await src.request("/events?q=Paged&game=Chess");
    expect(res.status).toBe(200);
    const html = await res.text();
    const titles = cardTitleTexts(html);
    expect(titles).toContain("Paged Chess Meetup");
    expect(titles).not.toContain("Paged Go Meetup");
    expect(titles).not.toContain("Unrelated Chess Meetup");
    const status = statusInner(html, EVENTS_SEARCH_STATUS_TESTID);
    expect(status).not.toBeNull();
    expect(status!).toContain("Paged");
    expect(status!).toMatch(/chess/i);
  });

  it("keeps q/page/view params while the filter rides in view and pager links", async () => {
    const rows = Array.from({ length: 21 }, (_, i) =>
      eventRow({
        title: `Chess Paged ${i}`,
        game: "Chess",
        startsAt: new Date(Date.UTC(2099, 6, 1, 18 + i)),
        endsAt: new Date(Date.UTC(2099, 6, 1, 20 + i)),
      }),
    );
    const go = Array.from({ length: 20 }, (_, i) =>
      eventRow({
        title: `Go Paged ${i}`,
        game: "Go",
        startsAt: new Date(Date.UTC(2099, 7, 1, 18)),
        endsAt: new Date(Date.UTC(2099, 7, 1, 20)),
      }),
    );
    const src = gameScheduleFixture({ upcoming: [...rows, ...go] });
    const res = await src.request("/events?game=Chess&q=Paged");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Page 1 of 2.");
    expect(html).toContain(`data-testid="${EVENTS_PAGER_TESTID}"`);
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe("Chess");
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_CALENDAR_TESTID))).toBe("Chess");
    expect(gameParamOf(hrefFor(html, EVENTS_PAGER_NEXT_TESTID))).toBe("Chess");
    expect(html).toContain('name="q"');
    expect(selectFor(html)).not.toBeNull();

    const second = await src.request("/events?game=Chess&page=2");
    expect(second.status).toBe(200);
    const page2 = await second.text();
    expect(page2).toContain("Page 2 of 2.");
    expect(page2).toContain("Chess Paged 20");
    expect(page2).not.toContain("Go Paged 0");
    expect(gameParamOf(hrefFor(page2, EVENTS_PAGER_PREV_TESTID))).toBe("Chess");
  });
});

describe("Hono list: unknown and blank degrade to unfiltered", () => {
  it("unknown game renders unfiltered with All selected and no 400", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const res = await src.request("/events?game=NoSuchGame");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Go Night Gamma");
    expect(html).toContain(`data-testid="${EVENT_CARD_TESTID}"`);
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(
      optionsOf(select!)
        .filter((o) => o.selected)
        .map((o) => o.label),
    ).toEqual([ALL_GAMES_LABEL]);
    expect((statusInner(html, EVENTS_SEARCH_STATUS_TESTID) ?? "").trim()).toBe("");
  });

  it("unknown game preserves the existing search-status copy for q", async () => {
    const chessPaged = eventRow({ title: "Paged Chess Meetup", game: "Chess" });
    const goPaged = eventRow({ title: "Paged Go Meetup", game: "Go" });
    const src = gameScheduleFixture({ upcoming: [chessPaged, goPaged] });
    const res = await src.request("/events?q=Paged&game=NoSuchGame");
    expect(res.status).toBe(200);
    const html = await res.text();
    const titles = cardTitleTexts(html);
    expect(titles).toContain("Paged Chess Meetup");
    expect(titles).toContain("Paged Go Meetup");
    expect(statusInner(html, EVENTS_SEARCH_STATUS_TESTID)).toContain(eventsSearchHitCopy("Paged"));
    const select = selectFor(html);
    expect(select).not.toBeNull();
  });

  it.each(["", "   "])("blank game %j renders unfiltered with All selected", async (raw) => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const res = await src.request(`/events?game=${encodeURIComponent(raw)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Go Night Gamma");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(
      optionsOf(select!)
        .filter((o) => o.selected)
        .map((o) => o.label),
    ).toEqual([ALL_GAMES_LABEL]);
  });
});

describe("Hono list: hostile game strings", () => {
  it("escapes a hostile param, stays unfiltered, and keeps it URL-encoded in links", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const hostile = "<script>alert(1)</script>";
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const res = await src.request(`/events?game=${encodeURIComponent(hostile)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Go Night Gamma");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain(hostile);
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe(hostile);
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_CALENDAR_TESTID))).toBe(hostile);
    const select = selectFor(html);
    expect(select).not.toBeNull();
  });

  it("escapes a hostile stored game in options and cards", async () => {
    const hostileGame = '"><img src=x onerror=alert(1)>';
    const hostile = eventRow({ title: "Hostile Game Night", game: hostileGame });
    const chess = eventRow({ title: "Chess Night Calm", game: "Chess" });
    const literalEntities = "&lt; &amp; &gt; &quot; &#x27;";
    const entityGame = eventRow({ title: "Literal Entity Night", game: literalEntities });
    const src = gameScheduleFixture({ upcoming: [hostile, chess, entityGame] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain(hostileGame);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(optionsOf(select!).map((o) => o.label)).toContain(hostileGame);
    expect(select!).toContain("&amp;lt; &amp;amp; &amp;gt; &amp;quot; &amp;#x27;");
    expect(optionsOf(select!).map((o) => o.label)).toContain(literalEntities);
  });

  it("filters an ampersand game without breaking markup", async () => {
    const randd = eventRow({ title: "R&D Night", game: "R&D" });
    const chess = eventRow({ title: "Chess Night Calm", game: "Chess" });
    const src = gameScheduleFixture({ upcoming: [randd, chess] });
    const res = await src.request(`/events?game=${encodeURIComponent("R&D")}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("R&amp;D Night");
    expect(html).not.toContain("Chess Night Calm");
    expect(html).not.toContain('value="R&D"');
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe("R&D");
    const select = selectFor(html);
    expect(select).not.toBeNull();
  });
});

describe("Hono calendar: game filtering", () => {
  it("filters the month grid and keeps the game in month steps", async () => {
    const julyChess = eventRow({
      title: "July Chess Grid",
      game: "Chess",
      startsAt: new Date("2099-07-10T19:00:00Z"),
      endsAt: new Date("2099-07-10T21:00:00Z"),
    });
    const julyGo = eventRow({
      title: "July Go Grid",
      game: "Go",
      startsAt: new Date("2099-07-11T19:00:00Z"),
      endsAt: new Date("2099-07-11T21:00:00Z"),
    });
    const augChess = eventRow({
      title: "August Chess Grid",
      game: "Chess",
      startsAt: new Date("2099-08-10T19:00:00Z"),
      endsAt: new Date("2099-08-10T21:00:00Z"),
    });
    const src = gameScheduleFixture({
      upcoming: [julyChess, julyGo, augChess],
      monthRows: [julyChess, julyGo],
    });
    const res = await src.request("/events?view=calendar&month=2099-07&game=Chess");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).toContain("July Chess Grid");
    expect(html).not.toContain("July Go Grid");
    expect(html).not.toContain("August Chess Grid");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    const selected = optionsOf(select!).filter((o) => o.selected);
    expect(selected).toHaveLength(1);
    expect(norm(selected[0]!.label)).toBe("chess");
    const prevTag = /<a\b[^>]*aria-label="Previous month"[^>]*>/.exec(html)?.[0];
    const prev = prevTag && /href="([^"]+)"/.exec(prevTag)?.[1];
    const nextTag = /<a\b[^>]*aria-label="Next month"[^>]*>/.exec(html)?.[0];
    const next = nextTag && /href="([^"]+)"/.exec(nextTag)?.[1];
    expect(gameParamOf(prev?.replaceAll("&amp;", "&") ?? null)).toBe("Chess");
    expect(gameParamOf(next?.replaceAll("&amp;", "&") ?? null)).toBe("Chess");
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe("Chess");
  });

  it("unknown game in the calendar view degrades to the unfiltered grid", async () => {
    const julyChess = eventRow({ title: "July Chess Grid", game: "Chess" });
    const julyGo = eventRow({ title: "July Go Grid", game: "Go" });
    const src = gameScheduleFixture({
      upcoming: [julyChess, julyGo],
      monthRows: [julyChess, julyGo],
    });
    const res = await src.request("/events?view=calendar&month=2099-07&game=NoSuchGame");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("July Chess Grid");
    expect(html).toContain("July Go Grid");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(
      optionsOf(select!)
        .filter((o) => o.selected)
        .map((o) => o.label),
    ).toEqual([ALL_GAMES_LABEL]);
  });
});

describe("Kit parity: same select, filtering and escaping", () => {
  async function kitHtml(path: string, src: ReturnType<typeof gameScheduleFixture>) {
    const url = new URL(path, APP_URL);
    const collected: Record<string, string> = {};
    const data = await loadEventsPage({
      env: src.env,
      url,
      method: "GET",
      island: false,
      request: new Request(url),
      setHeaders: (headers) => Object.assign(collected, headers),
      deleteJoinCookie: () => {},
      dbForFn: async () => src.db,
      sessionForFn: async () => null,
      journeyForFn: async () => null,
      discordForFn: () => src.source,
    });
    const rendered = await renderEventsHtml(data as never, collected);
    expect(rendered.status).toBe(200);
    return rendered.body;
  }

  it("renders the same select and filters the list like Hono", async () => {
    const { chessAlpha, chessBeta, goGamma, draft } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, chessBeta, goGamma, draft] });
    const html = await kitHtml("/events?game=Chess", src);
    expect(html).toContain("Chess Night Alpha");
    expect(html).toContain("Chess Night Beta");
    expect(html).not.toContain("Go Night Gamma");
    expect(html).toContain(`data-testid="${EVENTS_LIST_TESTID}"`);
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(select!).toContain('name="game"');
    const options = optionsOf(select!);
    expect(options.map((o) => o.label)).toContain(ALL_GAMES_LABEL);
    expect(options.map((o) => norm(o.label))).not.toContain("draftgame");
    const selected = options.filter((o) => o.selected);
    expect(selected).toHaveLength(1);
    expect(norm(selected[0]!.label)).toBe("chess");
    expect(statusInner(html, EVENTS_SEARCH_STATUS_TESTID)).toMatch(/chess/i);
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_CALENDAR_TESTID))).toBe("Chess");
  });

  it("filters the Kit month grid with the game in month steps", async () => {
    const julyChess = eventRow({ title: "July Chess Grid", game: "Chess" });
    const julyGo = eventRow({ title: "July Go Grid", game: "Go" });
    const src = gameScheduleFixture({
      upcoming: [julyChess, julyGo],
      monthRows: [julyChess, julyGo],
    });
    const html = await kitHtml("/events?view=calendar&month=2099-07&game=Chess", src);
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).toContain("July Chess Grid");
    expect(html).not.toContain("July Go Grid");
    const select = selectFor(html);
    expect(select).not.toBeNull();
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe("Chess");
  });

  it("degrades unknown and blank games to unfiltered like Hono", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    for (const raw of ["NoSuchGame", "", "   "]) {
      const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
      const html = await kitHtml(`/events?game=${encodeURIComponent(raw)}`, src);
      expect(html, `game=${JSON.stringify(raw)}`).toContain("Chess Night Alpha");
      expect(html, `game=${JSON.stringify(raw)}`).toContain("Go Night Gamma");
      const select = selectFor(html);
      expect(select, `game=${JSON.stringify(raw)}`).not.toBeNull();
      expect(
        optionsOf(select!)
          .filter((o) => o.selected)
          .map((o) => o.label),
        `game=${JSON.stringify(raw)}`,
      ).toEqual([ALL_GAMES_LABEL]);
    }
  });

  it("escapes hostile games like Hono", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const hostile = "<script>alert(1)</script>";
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const html = await kitHtml(`/events?game=${encodeURIComponent(hostile)}`, src);
    expect(html).toContain("Chess Night Alpha");
    expect(html).not.toContain(hostile);
    expect(gameParamOf(hrefFor(html, EVENTS_VIEW_LIST_TESTID))).toBe(hostile);
    expect(selectFor(html)).not.toBeNull();
  });
});

describe("bounded reads: distinct once, filtered paging reused", () => {
  it("issues the distinct list once per list request, published-only and limited", async () => {
    const { chessAlpha, goGamma, draft } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma, draft] });
    const res = await src.request("/events?game=Chess");
    expect(res.status).toBe(200);
    await res.text();
    const distinct = distinctQueries(src.queries);
    expect(distinct).toHaveLength(1);
    expect(distinct[0]!.sql).toMatch(/published/i);
    expect(distinct[0]!.sql).toMatch(/limit/i);
    const upcoming = upcomingQueries(src.queries);
    const counts = upcoming.filter((q) => /^select count/i.test(q.sql));
    const pages = upcoming.filter((q) => !/^select count/i.test(q.sql));
    expect(counts).toHaveLength(1);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.sql).toMatch(/limit/i);
    expect(counts.some((q) => bindsGame(q, "Chess"))).toBe(true);
    expect(pages.some((q) => bindsGame(q, "Chess"))).toBe(true);
  });

  it("issues the distinct list once for the calendar view, with the grid bound to the game", async () => {
    const julyChess = eventRow({ title: "July Chess Grid", game: "Chess" });
    const julyGo = eventRow({ title: "July Go Grid", game: "Go" });
    const src = gameScheduleFixture({
      upcoming: [julyChess, julyGo],
      monthRows: [julyChess, julyGo],
    });
    const res = await src.request("/events?view=calendar&month=2099-07&game=Chess");
    expect(res.status).toBe(200);
    await res.text();
    expect(distinctQueries(src.queries)).toHaveLength(1);
    const month = src.queries.filter((q) => q.sql.includes('"starts_at" < $'));
    expect(month.length).toBeGreaterThan(0);
    expect(month.some((q) => bindsGame(q, "Chess"))).toBe(true);
  });

  it("issues the distinct list once on the Kit load with the page bound to the game", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const url = new URL("/events?game=Chess", APP_URL);
    const collected: Record<string, string> = {};
    const data = await loadEventsPage({
      env: src.env,
      url,
      method: "GET",
      island: false,
      request: new Request(url),
      setHeaders: (headers) => Object.assign(collected, headers),
      deleteJoinCookie: () => {},
      dbForFn: async () => src.db,
      sessionForFn: async () => null,
      journeyForFn: async () => null,
      discordForFn: () => src.source,
    });
    const rendered = await renderEventsHtml(data as never, collected);
    expect(rendered.status).toBe(200);
    expect(distinctQueries(src.queries)).toHaveLength(1);
    expect(upcomingQueries(src.queries).some((q) => bindsGame(q, "Chess"))).toBe(true);
  });

  it("CONTROL: the unfiltered list keeps its paging shape", async () => {
    const { chessAlpha, goGamma } = chessGoFixture();
    const src = gameScheduleFixture({ upcoming: [chessAlpha, goGamma] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    await res.text();
    const upcoming = upcomingQueries(src.queries);
    expect(upcoming.filter((q) => /^select count/i.test(q.sql))).toHaveLength(1);
    const pages = upcoming.filter((q) => !/^select count/i.test(q.sql));
    expect(pages).toHaveLength(1);
    // Page one carries limit with the zero offset omitted by Drizzle.
    expect(pages[0]!.sql).toMatch(/limit/i);
    expect(upcoming.some((q) => bindsGame(q, "Chess"))).toBe(false);
  });
});

describe("CONTROL: existing search and calendar contracts", () => {
  it("search still hits and misses with the existing copy", async () => {
    const chessPaged = eventRow({ title: "Paged Chess Meetup", game: "Chess" });
    const src = gameScheduleFixture({ upcoming: [chessPaged] });
    const hit = await src.request("/events?q=Paged");
    expect(hit.status).toBe(200);
    const hitHtml = await hit.text();
    expect(cardTitleTexts(hitHtml)).toContain("Paged Chess Meetup");
    expect(statusInner(hitHtml, EVENTS_SEARCH_STATUS_TESTID)).toContain(
      eventsSearchHitCopy("Paged"),
    );
    const missSrc = gameScheduleFixture({ upcoming: [chessPaged] });
    const miss = await missSrc.request("/events?q=Zzzzy");
    expect(miss.status).toBe(200);
    expect(statusInner(await miss.text(), EVENTS_SEARCH_STATUS_TESTID)).toContain(
      eventsSearchMissCopy("Zzzzy"),
    );
  });

  it("search still forces the list view from a calendar URL", async () => {
    const chessPaged = eventRow({ title: "Paged Chess Meetup", game: "Chess" });
    const src = gameScheduleFixture({ upcoming: [chessPaged] });
    const res = await src.request("/events?view=calendar&month=2099-07&q=Paged");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data-view="list"');
  });
});

for (const adapter of ["Hono", "Kit"] as const) {
  describe(`${adapter}: game-filter coverage regressions`, () => {
    async function htmlFor(path: string, src: ReturnType<typeof gameScheduleFixture>) {
      if (adapter === "Hono") {
        const response = await src.request(path);
        expect(response.status).toBe(200);
        return response.text();
      }
      const url = new URL(path, APP_URL);
      const headers: Record<string, string> = {};
      const data = await loadEventsPage({
        env: src.env,
        url,
        method: "GET",
        island: false,
        request: new Request(url),
        setHeaders: (values) => Object.assign(headers, values),
        deleteJoinCookie: () => {},
        dbForFn: async () => src.db,
        sessionForFn: async () => null,
        journeyForFn: async () => null,
        discordForFn: () => src.source,
      });
      const response = await renderEventsHtml(data as never, headers);
      expect(response.status).toBe(200);
      return response.body;
    }

    it.each(["list", "calendar"])(
      "excludes a nonempty Discord source only when a recognized game is active (%s)",
      async (view) => {
        const chess = eventRow({ title: "Local Chess Fixture", game: "Chess" });
        const transient = {
          discordId: "1545644954272137999",
          status: "scheduled" as const,
          title: "Discord Native Fixture",
          description: null,
          location: null,
          startsAt: new Date("2099-07-15T21:00:00Z"),
          endsAt: new Date("2099-07-15T23:00:00Z"),
        };
        const fixture = () =>
          gameScheduleFixture({
            upcoming: [chess],
            monthRows: [chess],
            source: discordSource([transient]),
          });
        const path = `/events?view=${view}&month=2099-07`;
        const control = await htmlFor(path, fixture());
        expect(control).toContain("Discord Native Fixture");
        expect(control).toContain("Local Chess Fixture");
        const filtered = await htmlFor(`${path}&game=Chess`, fixture());
        expect(filtered).not.toContain("Discord Native Fixture");
        expect(filtered).toContain("Local Chess Fixture");
      },
    );

    it.each([
      { query: "past=1", titles: ["Archive Chess Match", "Unrelated Chess Result"] },
      { query: "q=Archive", titles: ["Archive Chess Match"] },
      { query: "q=Archive&past=1", titles: ["Archive Chess Match"] },
    ])("filters nonempty past-drawer cards with $query", async ({ query, titles }) => {
      const past = [
        eventRow({ title: "Archive Chess Match", game: "Chess" }),
        eventRow({ title: "Archive Go Match", game: "Go" }),
        eventRow({ title: "Unrelated Chess Result", game: "Chess" }),
      ].map((row) => ({
        ...row,
        startsAt: new Date("2000-07-15T19:00:00Z"),
        endsAt: new Date("2000-07-15T21:00:00Z"),
      }));
      const future = eventRow({ title: "Upcoming Fixture", game: "Chess" });
      const fixture = () => gameScheduleFixture({ past, upcoming: [future], monthRows: [future] });
      const control = await htmlFor("/events?past=1", fixture());
      for (const row of past) expect(control).toContain(row.title);
      const path = `/events?game=Chess&${query}${query === "q=Archive" ? "&view=calendar" : ""}`;
      const filtered = await htmlFor(path, fixture());
      const drawer = /<ul\b[^>]*data-testid="events-past-list"[^>]*>[\s\S]*?<\/ul>/.exec(
        filtered,
      )?.[0];
      expect(drawer).toBeDefined();
      const cards = [
        ...drawer!.matchAll(/<article\b[^>]*data-testid="event-card"[^>]*>[\s\S]*?<\/article>/g),
      ];
      expect(cards).toHaveLength(titles.length);
      for (const title of titles) expect(cards.some(([card]) => card.includes(title))).toBe(true);
      expect(filtered).not.toContain("Archive Go Match");
      if (query.startsWith("q=")) {
        expect(filtered).not.toContain("Unrelated Chess Result");
        expect(filtered).toContain('data-view="list"');
        expect(statusInner(filtered, EVENTS_SEARCH_STATUS_TESTID)).toContain("Archive");
      }
    });

    it("follows a rendered grid day-jump to the filtered page and target card", async () => {
      const upcoming = Array.from({ length: 21 }, (_, i) => [
        eventRow({
          title: `Jump Go ${i}`,
          game: "Go",
          startsAt: new Date(Date.UTC(2099, 6, 1, 18 + i * 2)),
        }),
        eventRow({
          title: `Jump Chess ${i}`,
          game: "Chess",
          startsAt: new Date(Date.UTC(2099, 6, 1, 19 + i * 2)),
        }),
      ]).flat();
      const target = upcoming.at(-1)!;
      const fixture = () => gameScheduleFixture({ upcoming, monthRows: upcoming });
      const grid = await htmlFor("/events?view=calendar&month=2099-07&game=Chess", fixture());
      const jumps = [...grid.matchAll(/<a\b[^>]*\bdata-cal-jump(?:="[^"]*")?[^>]*>[\s\S]*?<\/a>/g)];
      const targetLink = jumps.find(([tag]) => tag.includes("Jump Chess 20"))?.[0];
      expect(targetLink).toBeDefined();
      const href = /href="([^"]+)"/.exec(targetLink!)?.[1]?.replaceAll("&amp;", "&");
      expect(href).toBeDefined();
      const url = new URL(href!, APP_URL);
      expect(url.searchParams.get("game")).toBe("Chess");
      expect(url.searchParams.get("event")).toBe(target.eventKey);
      const jumped = await htmlFor(`${url.pathname}${url.search}`, fixture());
      expect(jumped).toContain("Page 2 of 2.");
      expect(jumped).toContain(`id="event-${target.eventKey}"`);
      expect(jumped).toContain("Jump Chess 20");
      expect(jumped).not.toContain("Jump Chess 19");
      expect(jumped).not.toContain("Jump Go ");
      const control = await htmlFor(`/events?event=${target.eventKey}`, fixture());
      expect(control).toContain("Page 3 of 3.");
      expect(control).toContain(`id="event-${target.eventKey}"`);
    });

    for (const view of ["list", "calendar"]) {
      it.each(["chess", "CHESS", "  Chess  "])(
        `selects and announces canonical Chess for %j (${view})`,
        async (raw) => {
          const { chessAlpha, goGamma } = chessGoFixture();
          const src = gameScheduleFixture({
            upcoming: [chessAlpha, goGamma],
            monthRows: [chessAlpha, goGamma],
          });
          const html = await htmlFor(
            `/events?view=${view}&month=2099-07&game=${encodeURIComponent(raw)}`,
            src,
          );
          const select = selectFor(html);
          expect(select).not.toBeNull();
          expect(optionsOf(select!).filter((option) => option.selected)).toEqual([
            { value: "Chess", label: "Chess", selected: true },
          ]);
          expect(statusInner(html, EVENTS_SEARCH_STATUS_TESTID)).toBe(
            "Showing events for “Chess”.",
          );
          expect(html).toContain("Chess Night Alpha");
          expect(html).not.toContain("Go Night Gamma");
        },
      );

      it(`CONTROL: unknown game selects only All games (${view})`, async () => {
        const { chessAlpha, goGamma } = chessGoFixture();
        const src = gameScheduleFixture({
          upcoming: [chessAlpha, goGamma],
          monthRows: [chessAlpha, goGamma],
        });
        const html = await htmlFor(`/events?view=${view}&month=2099-07&game=Unknown`, src);
        const select = selectFor(html);
        expect(select).not.toBeNull();
        expect(optionsOf(select!).filter((option) => option.selected)).toEqual([
          { value: "", label: "All games", selected: true },
        ]);
        expect((statusInner(html, EVENTS_SEARCH_STATUS_TESTID) ?? "").trim()).toBe("");
        expect(html).toContain("Chess Night Alpha");
        expect(html).toContain("Go Night Gamma");
      });
    }
  });
}
