import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { runInNewContext } from "node:vm";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./helpers/site-app";
import type { Db } from "../src/db/index";
import { events } from "../src/db/admin-schema";
import type { Env } from "../src/env";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import type { DiscordEventsSource } from "../src/events/discord-transients";
import { renderEventsHtml } from "./helpers/kit-events-html";
import {
  EVENTS_CALENDAR_GRID_TESTID,
  EVENTS_EMPTY_COPY,
  EVENTS_EMPTY_ERROR_TESTID,
  EVENTS_EMPTY_NEVER_TESTID,
  EVENTS_SEARCH_MAX_LENGTH,
  calendarMonthLabel,
} from "../src/islands/contracts";

const APP_URL = "https://calendar.example.test";
const INVITE = "https://discord.gg/example";

const THIS_MONTH_TESTID = "calendar-this-month";
const MONTH_JUMP_TESTID = "calendar-month-jump";
const MONTH_JUMP_SUBMIT_TESTID = "calendar-month-jump-submit";
const MONTH_EMPTY_TESTID = "calendar-month-empty";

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
  const start = over.startsAt ?? new Date(Date.UTC(2026, 11, 15, 20));
  const end = over.endsAt ?? new Date(start.getTime() + 7200_000);
  return {
    id: n,
    icsSequence: 1n,
    eventKey: `ev-${n}`,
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

function calendarFixture(args: {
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
  const logs: { normalizedQuery: string; resultCount: number }[] = [];
  const columns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
  const encode = (row: typeof events.$inferSelect) =>
    columns.map((k) => {
      const v = row[k];
      return v instanceof Date ? v.toISOString() : v;
    });
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.startsWith("select distinct")) {
      const games = [
        ...new Set(
          [...upcoming, ...monthRows, ...past]
            .filter((row) => row.status === "published")
            .map((row) => row.game?.trim())
            .filter((game): game is string => !!game),
        ),
      ];
      return { rows: games.slice(0, Number(params.at(-1))).map((game) => [game]) };
    }
    if (sql.includes('from "rsvps"')) return { rows: [] };
    if (sql.startsWith('select "discord_event_id" from "events"')) {
      return {
        rows: [...upcoming, ...past]
          .filter((r) => params.includes(r.discordEventId))
          .map((r) => [r.discordEventId]),
      };
    }
    if (sql.includes('"starts_at" < $')) return { rows: monthRows.map(encode) };
    let rows = /"ends_at" </.test(sql) ? past : upcoming;
    const bound = params.find(
      (p): p is string => typeof p === "string" && p.startsWith("%") && p.endsWith("%"),
    );
    if (bound) {
      const term = bound.slice(1, -1).replace(/\\(.)/g, "$1").toLowerCase();
      rows = rows.filter(
        (r) =>
          r.title.toLowerCase().includes(term) ||
          (r.description ?? "").toLowerCase().includes(term),
      );
    }
    if (/^select count/i.test(sql)) return { rows: [[rows.length]] };
    if (sql.includes("limit")) rows = rows.slice(0, Number(params.at(-1)));
    return { rows: rows.map(encode) };
  });
  Object.assign(db, {
    transaction: async (fn: (tx: Db) => Promise<void>) =>
      fn({
        execute: async () => {},
        insert: () => ({
          values: async (row: (typeof logs)[number]) => {
            logs.push(row);
          },
        }),
      } as unknown as Db),
  });
  const env = {
    ...baseEnv,
    ADMIN_DB: db as unknown as Db,
    DISCORD_EVENTS: source,
  } as unknown as Env;
  return {
    env,
    queries,
    logs,
    request: (path: string, init?: RequestInit) => app.request(path, init, env),
  };
}

function anchorFor(html: string, text: string, testid?: string): string | null {
  const tag = new RegExp(
    `<a\\b[^>]*${testid ? `data-testid="${testid}"[^>]*` : ""}>${text}</a>`,
  ).exec(html)?.[0];
  const href = tag && /href="([^"]+)"/.exec(tag)?.[1];
  return href ? href.replaceAll("&amp;", "&") : null;
}

function formFor(html: string, testid: string): string | null {
  return (
    new RegExp(`<form\\b[^>]*data-testid="${testid}"[^>]*>([\\s\\S]*?)</form>`).exec(html)?.[0] ??
    null
  );
}

function blockFor(html: string, testid: string): string | null {
  return (
    new RegExp(`<div\\b[^>]*data-testid="${testid}"[^>]*>([\\s\\S]*?)</div>`).exec(html)?.[0] ??
    null
  );
}

beforeEach(() => __resetAnonEventCacheForTests());
afterEach(() => vi.useRealTimers());

function boundaryFixture(nowIso: string, pastZone: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(nowIso));
  const dec = eventRow({
    eventKey: "dec-keep",
    title: "December raid",
    startsAt: new Date("2026-12-15T20:00:00Z"),
    endsAt: new Date("2026-12-15T22:00:00Z"),
    timezone: "UTC",
  });
  const zoneRow = eventRow({
    eventKey: "zone-keep",
    title: "Zone fixture",
    startsAt: new Date("2026-09-15T20:00:00Z"),
    endsAt: new Date("2026-09-15T22:00:00Z"),
    timezone: pastZone,
  });
  return calendarFixture({ upcoming: [dec], past: [zoneRow] });
}

describe("This month anchor", () => {
  it.each([
    ["2026-10-31T23:30:00Z", "Etc/GMT-1", "2026-10", "2026-11"],
    ["2026-12-31T23:30:00Z", "Etc/GMT-1", "2026-12", "2027-01"],
    ["2026-01-01T00:30:00Z", "Etc/GMT+1", "2026-01", "2025-12"],
    ["2026-10-31T23:30:00Z", "invalid-zone", "2026-10", "2026-10"],
    ["2026-06-15T12:00:00Z", "Pacific/Kiritimati", "2026-06", "2026-06"],
  ])(
    "points at the model-zone current month (now=%s zone=%s)",
    async (now, zone, selected, expected) => {
      const src = boundaryFixture(now, zone);
      const response = await src.request(`/events?view=calendar&month=${selected}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const href = anchorFor(html, "This month", THIS_MONTH_TESTID);
      expect(href).not.toBeNull();
      const url = new URL(href!, APP_URL);
      expect(url.pathname).toBe("/events");
      expect(url.searchParams.get("view")).toBe("calendar");
      expect(url.searchParams.get("month")).toBe(expected);
      expect(url.searchParams.get("past")).toBeNull();
    },
  );

  it("retains the committed past state on the This month anchor", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10&past=1");
    expect(response.status).toBe(200);
    const href = anchorFor(await response.text(), "This month", THIS_MONTH_TESTID);
    expect(href).not.toBeNull();
    const url = new URL(href!, APP_URL);
    expect(url.searchParams.get("view")).toBe("calendar");
    expect(url.searchParams.get("month")).toBe("2026-11");
    expect(url.searchParams.get("past")).toBe("1");
  });

  it("anchors from the same month it names (no self-link drift)", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-11");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-month="2026-11"');
    const href = anchorFor(html, "This month", THIS_MONTH_TESTID);
    expect(href).not.toBeNull();
    expect(new URL(href!, APP_URL).searchParams.get("month")).toBe("2026-11");
  });
});

describe("native GET month-jump form", () => {
  it("renders a labelled GET form retaining view and the committed past state", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10&past=1");
    expect(response.status).toBe(200);
    const form = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    expect(form!).toMatch(/<form\b[^>]*method="get"/);
    expect(form!).toMatch(/<form\b[^>]*action="\/events"/);
    const monthInput = /<input\b[^>]*name="month"[^>]*>/.exec(form!)?.[0];
    expect(monthInput).toBeDefined();
    expect(monthInput!).toContain('type="month"');
    expect(monthInput!).toContain('value="2026-10"');
    const inputId = /id="([^"]+)"/.exec(monthInput!)?.[1];
    expect(inputId).toBeDefined();
    const label = new RegExp(`<label\\b[^>]*for="${inputId}"[^>]*>([\\s\\S]*?)</label>`).exec(
      form!,
    )?.[1];
    expect(label?.trim().length).toBeGreaterThan(0);
    expect(form!).toContain('name="view"');
    expect(form!).toContain('value="calendar"');
    expect(form!).toContain('name="past"');
    expect(form!).toContain('value="1"');
    expect(form!).toContain(`data-testid="${MONTH_JUMP_SUBMIT_TESTID}"`);
    expect(form!).toMatch(/<button\b[^>]*type="submit"/);
  });

  it("omits the past field when the drawer is closed", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const form = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    expect(form!).not.toContain('name="past"');
    expect(form!).toContain('name="view"');
  });

  it("never carries the search query (a jump is month-scoped)", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const form = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    expect(form!).not.toContain('name="q"');
  });

  it("bounds the month control to the supported grammar", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const form = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    const monthInput = /<input\b[^>]*name="month"[^>]*>/.exec(form!)?.[0];
    expect(monthInput).toContain('min="0001-01"');
    expect(monthInput).toContain('max="9999-12"');
  });

  it("CONTROL: full navigation GETs the chosen month with past kept", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-12&past=1");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-month="2026-12"');
    expect(html).toContain('data-past="1"');
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).toContain(calendarMonthLabel("2026-12"));
  });

  it("CONTROL: un-normalized month grammar still normalizes", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-3");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-month="2026-03"');
  });

  it("CONTROL: bad month still falls back instead of failing", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=bad");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).toContain('data-month="2026-12"');
  });

  it("CONTROL: search still forces the list view from a calendar URL", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10&q=raid");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-view="list"');
  });
});

describe("recognized game month-jump regression", () => {
  function gameFixture() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const chess = eventRow({ game: "Chess", title: "December chess night" });
    return calendarFixture({ upcoming: [chess], monthRows: [chess] });
  }

  function jumpFields(form: string): Map<string, { value: string }> {
    return new Map(
      [...form.matchAll(/<input\b[^>]*>/g)].map(([tag]) => [
        /\bname="([^"]+)"/.exec(tag)![1]!,
        { value: /\bvalue="([^"]*)"/.exec(tag)?.[1] ?? "" },
      ]),
    );
  }

  it.each([false, true])("native GET retains a recognized game (past=%s)", async (past) => {
    const src = gameFixture();
    const response = await src.request(
      `/events?view=calendar&month=2026-10&game=Chess${past ? "&past=1" : ""}`,
    );
    expect(response.status).toBe(200);
    const form = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    const fields = jumpFields(form!);
    fields.get("month")!.value = "2026-12";
    const params = new URLSearchParams([...fields].map(([name, field]) => [name, field.value]));
    expect(params.get("game")).toBe("Chess");
    expect(params.get("view")).toBe("calendar");
    expect(params.get("past")).toBe(past ? "1" : null);
    expect(params.has("q")).toBe(false);
    const jumped = await src.request(`/events?${params}`);
    expect(jumped.status).toBe(200);
    const html = await jumped.text();
    expect(html).toContain('data-month="2026-12"');
    expect(html).toMatch(/<option\b[^>]*value="Chess"[^>]*\bselected/);
    expect(html).toContain("December chess night");
  });

  it.each([false, true])("island GET retains a recognized game (past=%s)", async (past) => {
    const src = gameFixture();
    const address = `${APP_URL}/events?view=calendar&month=2026-10&game=Chess${past ? "&past=1" : ""}`;
    const response = await src.request(address);
    expect(response.status).toBe(200);
    const formHtml = formFor(await response.text(), MONTH_JUMP_TESTID);
    expect(formHtml).not.toBeNull();
    const fields = jumpFields(formHtml!);
    fields.get("month")!.value = "2026-12";
    let submit: ((event: { preventDefault: () => void; submitter: null }) => void) | undefined;
    const jumpForm = {
      querySelector: (selector: string) => {
        const name = /^\[name="([^"]+)"\]$/.exec(selector)?.[1];
        return name ? (fields.get(name) ?? null) : null;
      },
      addEventListener: (name: string, handler: typeof submit) => {
        if (name === "submit") submit = handler;
      },
      contains: () => false,
    };
    const searchForm = { addEventListener: vi.fn() };
    const searchInput = { value: "", closest: () => searchForm, addEventListener: vi.fn() };
    const gameSelect = { value: "Chess", addEventListener: vi.fn() };
    const feedback = { textContent: "" };
    const content = { hidden: false };
    const statusNodes = new Map(
      [
        "events-loading",
        "events-view-status",
        "events-search-status",
        "events-past-status",
        "calendar-month-status",
      ].map((testid) => [`[data-testid="${testid}"]`, { hidden: true, textContent: "" }]),
    );
    const root = {
      dataset: { searchMaxLength: "255", loadError: "Unavailable" },
      querySelectorAll: () => [content],
      querySelector: (selector: string) => {
        if (selector === `[data-testid="${MONTH_JUMP_TESTID}"]`) return jumpForm;
        if (selector === '[data-testid="events-search"]') return searchInput;
        if (selector === 'select[name="game"]') return gameSelect;
        if (selector === '[data-cal-zone="content"]') return content;
        if (selector === "[data-cal-feedback]") return feedback;
        return statusNodes.get(selector) ?? null;
      },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      addEventListener: vi.fn(),
    };
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    runInNewContext(
      readFileSync(new NodeURL("../public/islands/events-calendar.js", import.meta.url), "utf8"),
      {
        URL,
        AbortController,
        fetch,
        document: { querySelector: () => root, activeElement: null },
        window: { location: new URL(address), addEventListener: vi.fn() },
      },
    );
    expect(submit).toBeDefined();
    const preventDefault = vi.fn();
    submit!({ preventDefault, submitter: null });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    const [href, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    const requested = new URL(href, APP_URL);
    expect(requested.pathname).toBe("/events");
    expect(requested.searchParams.get("game")).toBe("Chess");
    expect(requested.searchParams.get("month")).toBe("2026-12");
    expect(requested.searchParams.get("view")).toBe("calendar");
    expect(requested.searchParams.get("past")).toBe(past ? "1" : null);
    expect(requested.searchParams.has("q")).toBe(false);
    expect(init.headers).toMatchObject({ "x-two-island": "events-calendar" });
    await fetch.mock.results[0]!.value;
  });
});

describe("empty-month guidance and recovery", () => {
  it("keeps the grid and names the empty month with a list recovery link", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    const block = blockFor(html, MONTH_EMPTY_TESTID);
    expect(block).not.toBeNull();
    expect(block!).toContain(calendarMonthLabel("2026-10"));
    expect(block!).not.toContain(EVENTS_EMPTY_COPY.neverTitle);
    expect(block!).not.toContain(EVENTS_EMPTY_COPY.gapTitle);
    const href = anchorFor(block!, "Upcoming events");
    expect(href).not.toBeNull();
    expect(href!).toBe("/events");
  });

  it("retains the committed past state on the recovery link", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10&past=1");
    expect(response.status).toBe(200);
    const block = blockFor(await response.text(), MONTH_EMPTY_TESTID);
    expect(block).not.toBeNull();
    expect(anchorFor(block!, "Upcoming events")).toBe("/events?past=1");
  });

  it("treats spillover-day rows as an empty selected month", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T12:00:00Z"));
    const spill = eventRow({
      eventKey: "spill-keep",
      title: "Spillover raid",
      startsAt: new Date("2026-09-30T20:00:00Z"),
      endsAt: new Date("2026-09-30T22:00:00Z"),
      timezone: "UTC",
    });
    const dec = eventRow({
      eventKey: "dec-keep",
      title: "December raid",
      startsAt: new Date("2026-12-15T20:00:00Z"),
      endsAt: new Date("2026-12-15T22:00:00Z"),
      timezone: "UTC",
    });
    const src = calendarFixture({ upcoming: [spill, dec], monthRows: [spill] });
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    const cell = new RegExp('<td[^>]*data-date="2026-09-30"[^>]*>([\\s\\S]*?)</td>').exec(
      html,
    )?.[1];
    expect(cell).toContain("data-cal-jump");
    expect(cell).toContain("Spillover raid");
    const block = blockFor(html, MONTH_EMPTY_TESTID);
    expect(block).not.toBeNull();
    expect(block!).toContain(calendarMonthLabel("2026-10"));
  });

  it("CONTROL: in-month events suppress the guidance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const mid = eventRow({
      eventKey: "oct-keep",
      title: "October raid",
      startsAt: new Date("2026-10-15T20:00:00Z"),
      endsAt: new Date("2026-10-15T22:00:00Z"),
      timezone: "UTC",
    });
    const src = calendarFixture({ upcoming: [mid], monthRows: [mid] });
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).not.toContain(`data-testid="${MONTH_EMPTY_TESTID}"`);
  });

  it("CONTROL: a fully empty schedule keeps the never state, not month guidance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const src = calendarFixture({});
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_EMPTY_NEVER_TESTID}"`);
    expect(html).not.toContain(`data-testid="${MONTH_EMPTY_TESTID}"`);
  });
});

describe("source-failure suppression", () => {
  it("CONTROL: a failed source suppresses the definitive empty-month claim", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T23:30:00Z"));
    const failed = calendarFixture({
      upcoming: [
        eventRow({
          eventKey: "dec-keep",
          title: "December raid",
          startsAt: new Date("2026-12-15T20:00:00Z"),
          endsAt: new Date("2026-12-15T22:00:00Z"),
        }),
      ],
      past: [
        eventRow({
          eventKey: "zone-keep",
          title: "Zone fixture",
          startsAt: new Date("2026-09-15T20:00:00Z"),
          endsAt: new Date("2026-09-15T22:00:00Z"),
          timezone: "Etc/GMT-1",
        }),
      ],
      source: discordSource([], true),
    });
    const response = await failed.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(html).not.toContain(`data-testid="${EVENTS_EMPTY_ERROR_TESTID}"`);
    expect(html).not.toContain(`data-testid="${MONTH_EMPTY_TESTID}"`);
  });

  it("CONTROL: a full outage keeps the error state precedence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const src = calendarFixture({ source: discordSource([], true) });
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-testid="${EVENTS_EMPTY_ERROR_TESTID}"`);
    expect(html).not.toContain(`data-testid="${MONTH_EMPTY_TESTID}"`);
  });
});

describe("read budget", () => {
  it("CONTROL: the empty-month render adds no queries and no analytics", async () => {
    const src = boundaryFixture("2026-10-31T23:30:00Z", "Etc/GMT-1");
    const response = await src.request("/events?view=calendar&month=2026-10");
    expect(response.status).toBe(200);
    await response.text();
    expect(src.logs).toEqual([]);
    expect(src.queries.filter((query) => !query.sql.startsWith("select distinct"))).toHaveLength(8);
    const facets = src.queries.filter((query) => query.sql.startsWith("select distinct"));
    expect(facets).toHaveLength(1);
    expect(facets[0]!.sql).toMatch(/^select distinct trim\("game"\) from "events"/);
    expect(facets[0]!.sql).toContain('"events"."status" = \'published\'');
    expect(facets[0]!.sql).toContain('trim("events"."game") <> \'\'');
    expect(facets[0]!.sql).toMatch(/limit \$\d+$/);
    expect(facets[0]!.params).toEqual([100]);
    for (const query of src.queries) {
      expect(query.sql).toMatch(/from "(events|rsvps)"/);
    }
  });
});

describe("Kit shared render", () => {
  const headers = { "cache-control": "public, max-age=60", vary: "Cookie, X-Two-Island" };
  const kitData = () => ({
    state: { view: "calendar", month: "2026-10", q: "", past: false, page: 1 },
    upcoming: [
      {
        discordId: "dec-1",
        status: "scheduled" as const,
        title: "December raid",
        description: null,
        location: null,
        startsAt: new Date("2026-12-15T20:00:00Z"),
        endsAt: new Date("2026-12-15T22:00:00Z"),
      },
    ],
    past: [],
    zone: "Etc/GMT-1",
    now: new Date("2026-10-31T23:30:00Z"),
    totalPages: 1,
    emptyState: null,
    games: [],
    gameFilter: null,
    robots: undefined,
    discordFailed: false,
    member: false,
    moderator: false,
    inviteUrl: INVITE,
    appUrl: APP_URL,
    canonical: `${APP_URL}/events`,
    loginReturnTo: "/events?view=calendar&month=2026-10",
    joinResult: null,
    queryTooLong: false,
  });

  it("shares the This month anchor, jump form and empty-month guidance", async () => {
    const rendered = await renderEventsHtml({ ...kitData() } as never, headers);
    const href = anchorFor(rendered.body, "This month", THIS_MONTH_TESTID);
    expect(href).not.toBeNull();
    expect(new URL(href!, APP_URL).searchParams.get("month")).toBe("2026-11");
    const form = formFor(rendered.body, MONTH_JUMP_TESTID);
    expect(form).not.toBeNull();
    expect(form!).toMatch(/<form\b[^>]*method="get"/);
    expect(form!).toContain('name="month"');
    const block = blockFor(rendered.body, MONTH_EMPTY_TESTID);
    expect(block).not.toBeNull();
    expect(block!).toContain(calendarMonthLabel("2026-10"));
  });

  it("CONTROL: shares the failed-source suppression", async () => {
    const rendered = await renderEventsHtml(
      { ...kitData(), discordFailed: true } as never,
      headers,
    );
    expect(rendered.body).toContain(`data-testid="${EVENTS_CALENDAR_GRID_TESTID}"`);
    expect(rendered.body).not.toContain(`data-testid="${MONTH_EMPTY_TESTID}"`);
  });

  it("CONTROL: pins the search-length hook the binder reads", async () => {
    const rendered = await renderEventsHtml({ ...kitData() } as never, headers);
    expect(rendered.body).toContain(`data-search-max-length="${EVENTS_SEARCH_MAX_LENGTH}"`);
  });
});
