// route-inventory: GET /events
// route-inventory: GET /events/past
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import type { Db } from "../src/db/index";
import { events } from "../src/db/admin-schema";
import type { Env } from "../src/env";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import type { DiscordEventsSource } from "../src/events/discord-transients-types";
import { CalCard } from "../src/events/pages-calendar-card";
import type { PublicEvent } from "../src/events/reads";
import { loadEventsPage } from "../src/kit-events";
import { renderEventsHtml } from "./helpers/kit-events-html";
import { EVENT_CANCELLED_TESTID, EVENT_CARD_TESTID } from "../src/islands/contracts";
import {
  ARCHIVE_NOW,
  ARCHIVE_ORIGIN,
  archiveReadFixture,
  archiveRow,
  archiveTwins,
  compileArchiveKit,
  requestArchive,
  type ArchiveTwin,
} from "./helpers/past-archive-search-acceptance";

const APP_URL = "https://schedule.example.test";
const INVITE = "https://discord.gg/example";

const HOST_TESTID = "event-card-host";
const HOST_PREFIX = "Hosted by ";

const baseEnv = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: INVITE,
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
} as unknown as Env;

type EventRow = typeof events.$inferSelect;

let eventSeq = 1000;
function scheduleRow(over: Partial<EventRow> = {}): EventRow {
  const n = ++eventSeq;
  const start = over.startsAt ?? new Date(Date.UTC(2099, 6, 15, 20));
  const end = over.endsAt ?? new Date(start.getTime() + 7200_000);
  return {
    id: n,
    icsSequence: 1n,
    eventKey: `01H${String(n).padStart(23, "0")}`,
    title: `Game night ${n}`,
    game: null,
    description: null,
    startsAt: start,
    endsAt: end,
    timezone: "UTC",
    location: null,
    organizer_name: null,
    join_url: null,
    join_instructions: null,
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

function scheduleFixture(args: {
  upcoming?: EventRow[];
  monthRows?: EventRow[];
  past?: EventRow[];
  source?: DiscordEventsSource;
}) {
  const upcoming = args.upcoming ?? [];
  const monthRows = args.monthRows ?? [];
  const past = args.past ?? [];
  const source = args.source ?? discordSource();
  const queries: { sql: string; params: unknown[] }[] = [];
  const columns = Object.keys(getTableColumns(events)) as (keyof EventRow)[];
  const encode = (row: EventRow) =>
    columns.map((k) => {
      const v = row[k];
      return v instanceof Date ? v.toISOString() : v;
    });
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params: [...params] });
    if (sql.includes('from "rsvps"')) return { rows: [] };
    if (sql.startsWith('select "discord_event_id" from "events"')) return { rows: [] };
    if (/select\s+distinct/i.test(sql) && /game/i.test(sql)) return { rows: [] };
    if (sql.includes('"starts_at" < $')) {
      return { rows: monthRows.map(encode) };
    }
    if (/"ends_at" </.test(sql)) {
      if (/^select count/i.test(sql)) return { rows: [[past.length]] };
      return { rows: past.map(encode) };
    }
    let rows = upcoming;
    if (sql.includes("!= 'draft'")) rows = rows.filter((row) => row.status !== "draft");
    if (/"event_key" = \$/.test(sql)) {
      rows = rows.filter((row) => params.includes(row.eventKey));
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
  const env = { ...baseEnv, ADMIN_DB: adminDb, DISCORD_EVENTS: source } as unknown as Env;
  return {
    db: adminDb,
    env,
    queries,
    source,
    request: (path: string, init?: RequestInit) => app.request(path, init, env),
  };
}

async function kitScheduleHtml(path: string, src: ReturnType<typeof scheduleFixture>) {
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

function unescapeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    "#39": "'",
    "#x27": "'",
  };
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x27);/g,
    (match, name: string) => entities[name] ?? match,
  );
}

function cardBlock(html: string, key: string): string {
  const anchor = html.indexOf(`data-event-key="${key}"`);
  expect(anchor, `card for ${key} is rendered`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<li", anchor), html.indexOf("</li>", anchor));
}

function hostInner(card: string): string | null {
  const match = new RegExp(`<p\\b[^>]*data-testid="${HOST_TESTID}"[^>]*>([\\s\\S]*?)</p>`).exec(
    card,
  );
  return match ? (match[1] ?? "") : null;
}

function scheduleInfoBlock(card: string): string | null {
  const nodes: DefaultTreeAdapterMap["node"][] = [
    parseFragment(card, { sourceCodeLocationInfo: true }),
  ];
  while (nodes.length) {
    const node = nodes.shift()!;
    if (
      "tagName" in node &&
      node.tagName === "div" &&
      node.attrs.some(
        (attr) => attr.name === "class" && attr.value.split(/\s+/).includes("schedule-info"),
      )
    ) {
      const location = node.sourceCodeLocation;
      return location?.endTag ? card.slice(location.startOffset, location.endOffset) : null;
    }
    if ("childNodes" in node) nodes.push(...node.childNodes);
  }
  return null;
}

describe("schedule-info containment controls", () => {
  const host = `<p data-testid="${HOST_TESTID}">Hosted by Mara</p>`;
  const title = '<div class="event-title"><div><h2>Archive night</h2></div></div>';

  it.each(["<h2>Archive night</h2>", title])(
    "CONTROL: includes the host after title markup %s",
    (heading) => {
      const info = `<div class="schedule-info">${heading}<p>Chess</p>${host}</div>`;
      expect(scheduleInfoBlock(`<li>${info}<span>Attendance</span></li>`)).toBe(info);
      expect(hostInner(scheduleInfoBlock(info)!)).toBe("Hosted by Mara");
    },
  );

  it.each(["before", "after"])(
    "CONTROL: rejects a host %s schedule-info, even with a nested title",
    (position) => {
      const info = `<div class="schedule-info">${title}<p>Chess</p></div>`;
      const card = position === "before" ? `<li>${host}${info}</li>` : `<li>${info}${host}</li>`;
      expect(hostInner(card), "negative control really contains a host").toBe("Hosted by Mara");
      expect(scheduleInfoBlock(card)).toBe(info);
      expect(scheduleInfoBlock(card)!).not.toContain(`data-testid="${HOST_TESTID}"`);
      expect(hostInner(scheduleInfoBlock(card)!)).toBeNull();
    },
  );

  it("CONTROL: preserves escaped text and ignores comment/attribute closing-tag decoys", () => {
    const escapedHost = `<p data-testid="${HOST_TESTID}">Hosted by &lt;img&gt; &amp; &quot;Mara&quot;</p>`;
    const info = `<div class="schedule-info scoped"><!-- </div> --><div title="</div>">${title}</div>${escapedHost}</div>`;
    expect(scheduleInfoBlock(`<li>${info}${host}</li>`)).toBe(info);
    expect(hostInner(scheduleInfoBlock(info)!)).toBe(
      "Hosted by &lt;img&gt; &amp; &quot;Mara&quot;",
    );
  });

  it("CONTROL: a missing schedule-info or a class-name substring is not containment", () => {
    expect(scheduleInfoBlock(`<li>${host}</li>`)).toBeNull();
    expect(scheduleInfoBlock(`<div class="not-schedule-info">${host}</div>`)).toBeNull();
  });
});

const stripTags = (html: string): string =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function directCard(e: PublicEvent, over: Partial<Parameters<typeof CalCard>[0]> = {}): string {
  return CalCard({
    e,
    zone: "UTC",
    isPast: false,
    member: true,
    inviteUrl: INVITE,
    loginReturnTo: null,
    ...over,
  })!.toString() as string;
}

function directRow(
  over: Partial<EventRow> & { goingCount: number; goingOccupancy: number },
): PublicEvent {
  const start = new Date(Date.UTC(2030, 6, 20, 19));
  return {
    id: 1,
    icsSequence: 1n,
    eventKey: "game-night-1",
    title: "Game night",
    game: null,
    description: null,
    startsAt: start,
    endsAt: new Date(start.getTime() + 7200_000),
    timezone: "UTC",
    location: null,
    organizer_name: null,
    join_url: null,
    join_instructions: null,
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
    ...over,
  } as PublicEvent;
}

const HOSTILE = '"><img src=x onerror=alert(1)><a href="';
const UNICODE_HOST = "Chloé — 東京 Café & co.";
const LONG_HOST = `${"Ada Lovelace ".repeat(9).trim()} — ${UNICODE_HOST}`;

beforeEach(() => __resetAnonEventCacheForTests());

describe("Hono CalCard direct: host line", () => {
  it("RED: organizer present renders the exact compact host copy inside schedule-info", () => {
    const html = directCard(
      directRow({ goingCount: 2, goingOccupancy: 2, organizer_name: "Mara" }),
    );
    expect(html).toContain(`data-testid="${EVENT_CARD_TESTID}"`);
    const host = hostInner(html);
    expect(
      host,
      'passing condition: <p data-testid="event-card-host">Hosted by Mara</p>',
    ).not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
    const info = scheduleInfoBlock(html);
    expect(info).not.toBeNull();
    expect(info!).toContain(`data-testid="${HOST_TESTID}"`);
    expect(host!).not.toContain("<a");
    expect(host!).not.toContain("href");
    expect(host!).not.toContain("/members/");
    expect(html).not.toContain("discord");
  });

  it("CONTROL: blank/missing organizer renders no host node and keeps badge + attendance", () => {
    for (const organizer of [null, undefined, "", "   "] as const) {
      const html = directCard(
        directRow({ goingCount: 1, goingOccupancy: 1, capacity: 4, organizer_name: organizer }),
      );
      expect(html, `organizer=${JSON.stringify(organizer)}`).toContain("1 of 4 going");
      expect(html, `organizer=${JSON.stringify(organizer)}`).toContain("schedule-date");
      expect(
        hostInner(html),
        `organizer=${JSON.stringify(organizer)} renders nothing extra`,
      ).toBeNull();
      expect(html, `organizer=${JSON.stringify(organizer)}`).not.toContain(HOST_TESTID);
    }
  });

  it("RED: HTML-shaped organizer renders escaped, never raw tags", () => {
    const html = directCard(
      directRow({ goingCount: 0, goingOccupancy: 0, organizer_name: HOSTILE }),
    );
    const host = hostInner(html);
    expect(host, "passing condition: host node carries the escaped name").not.toBeNull();
    expect(html).not.toContain(HOSTILE);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}${HOSTILE}`);
  });

  it("RED: long Unicode organizer renders fully with date badge + attendance in place", () => {
    const html = directCard(
      directRow({ goingCount: 3, goingOccupancy: 3, capacity: 8, organizer_name: LONG_HOST }),
    );
    const host = hostInner(html);
    expect(host, "passing condition: full long name in the host node").not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}${LONG_HOST}`);
    expect(html).toContain("schedule-date");
    expect(html).toContain("schedule-attendance");
    expect(html).toContain("3 of 8 going");
    expect(scheduleInfoBlock(html)!).toContain(`data-testid="${HOST_TESTID}"`);
  });

  it("RED: cancelled card with organizer keeps badge + host and offers no sign-in", () => {
    const html = directCard(
      directRow({ goingCount: 2, goingOccupancy: 2, status: "cancelled", organizer_name: "Mara" }),
      { member: false, loginReturnTo: "/events" },
    );
    expect(html).toContain(`data-testid="${EVENT_CANCELLED_TESTID}"`);
    const host = hostInner(html);
    expect(host, "passing condition: cancelled cards still name the host").not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
    expect(html).not.toContain('data-testid="signin"');
  });

  it("CONTROL: Discord transient renders no host node", () => {
    const html = CalCard({
      e: {
        discordId: "1545644954272137999",
        status: "scheduled",
        title: "Discord Native",
        description: null,
        location: null,
        startsAt: new Date("2030-07-15T21:00:00Z"),
        endsAt: new Date("2030-07-15T23:00:00Z"),
      },
      zone: "UTC",
      isPast: false,
      member: false,
      inviteUrl: INVITE,
      loginReturnTo: null,
    })!.toString() as string;
    expect(html).toContain(`data-testid="${EVENT_CARD_TESTID}"`);
    expect(hostInner(html)).toBeNull();
    expect(html).not.toContain(HOST_TESTID);
  });
});

describe("Hono schedule route: host on list cards", () => {
  it("RED: organizer row shows the host; blank row shows no host node", async () => {
    const hosted = scheduleRow({ title: "Hosted chess night", organizer_name: "Mara" });
    const blank = scheduleRow({ title: "Unhosted go night", organizer_name: "   " });
    const src = scheduleFixture({ upcoming: [hosted, blank] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Hosted chess night");
    expect(html).toContain("Unhosted go night");
    const hostedCard = cardBlock(html, hosted.eventKey);
    const host = hostInner(hostedCard);
    expect(
      host,
      'passing condition: schedule card carries <p data-testid="event-card-host">Hosted by Mara</p>',
    ).not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
    expect(host!).not.toContain("<a");
    const blankCard = cardBlock(html, blank.eventKey);
    expect(hostInner(blankCard), "blank organizer renders nothing extra").toBeNull();
    expect(blankCard).not.toContain(HOST_TESTID);
  });

  it("RED: hostile organizer on the route renders escaped with no raw markup", async () => {
    const row = scheduleRow({ title: "Hostile host night", organizer_name: HOSTILE });
    const src = scheduleFixture({ upcoming: [row] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    const card = cardBlock(html, row.eventKey);
    const host = hostInner(card);
    expect(host, "passing condition: escaped hostile name in the host node").not.toBeNull();
    expect(html).not.toContain(HOSTILE);
    expect(html).not.toContain("<img src=x");
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}${HOSTILE}`);
  });

  it("CONTROL: draft organizer never leaks onto the public schedule", async () => {
    const draft = scheduleRow({
      title: "Draft summit",
      status: "draft",
      organizer_name: "Secret Host",
    });
    const live = scheduleRow({ title: "Live night", organizer_name: "Mara" });
    const src = scheduleFixture({ upcoming: [draft, live] });
    const res = await src.request("/events");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(live.title);
    expect(html).not.toContain(draft.title);
    expect(html).not.toContain("Secret Host");
    expect(html).not.toContain(draft.eventKey);
  });

  it("CONTROL: one vs three cards issue the same number of event reads (no N+1)", async () => {
    const one = scheduleFixture({ upcoming: [scheduleRow({ organizer_name: "Mara" })] });
    const oneRes = await one.request("/events");
    expect(oneRes.status).toBe(200);
    await oneRes.text();
    const three = scheduleFixture({
      upcoming: [
        scheduleRow({ organizer_name: "Mara" }),
        scheduleRow({ organizer_name: "Theo" }),
        scheduleRow({ organizer_name: null }),
      ],
    });
    const threeRes = await three.request("/events");
    expect(threeRes.status).toBe(200);
    await threeRes.text();
    const eventReads = (queries: { sql: string }[]) =>
      queries.filter((q) => /from "events"/i.test(q.sql) && !q.sql.includes('from "rsvps"'));
    expect(eventReads(three.queries)).toHaveLength(eventReads(one.queries).length);
    for (const q of three.queries) {
      expect(
        q.sql.includes('"event_key" ='),
        `no keyed per-card read: ${q.sql.slice(0, 120)}`,
      ).toBe(false);
    }
  });
});

describe("Hono archive route: host on past cards", () => {
  it("RED: past card with organizer names the host; blank shows nothing extra", async () => {
    const hosted = archiveRow(901, { title: "Past hosted night", organizer_name: "Mara" });
    const blank = archiveRow(902, { title: "Past unhosted night", organizer_name: null });
    const fx = archiveReadFixture();
    fx.replaceRows([hosted, blank]);
    const res = await app.request(new Request(`${ARCHIVE_ORIGIN}/events/past`), {}, fx.env);
    expect(res.status).toBe(200);
    const html = await res.text();
    const hostedCard = cardBlock(html, hosted.eventKey);
    const host = hostInner(hostedCard);
    expect(host, "passing condition: archive card carries Hosted by Mara").not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
    const blankCard = cardBlock(html, blank.eventKey);
    expect(hostInner(blankCard), "blank organizer renders nothing extra").toBeNull();
    expect(blankCard).not.toContain(HOST_TESTID);
  });
});

describe("Kit schedule parity: same host copy through the Kit loader", () => {
  it("RED: Kit list renders the same host node as Hono for the same fixture", async () => {
    const hosted = scheduleRow({ title: "Hosted chess night", organizer_name: "Mara" });
    const blank = scheduleRow({ title: "Unhosted go night", organizer_name: "" });
    const src = scheduleFixture({ upcoming: [hosted, blank] });
    const html = await kitScheduleHtml("/events", src);
    expect(html).toContain("Hosted chess night");
    const hostedCard = cardBlock(html, hosted.eventKey);
    const host = hostInner(hostedCard);
    expect(host, "passing condition: Kit schedule card carries Hosted by Mara").not.toBeNull();
    expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
    expect(host!).not.toContain("<a");
    expect(hostInner(cardBlock(html, blank.eventKey))).toBeNull();
  });
});

describe("Kit + Hono archive twins: compiled Svelte vs Hono card", () => {
  let kit: Awaited<ReturnType<typeof compileArchiveKit>>;
  beforeAll(async () => {
    kit = await compileArchiveKit();
  }, 60_000);
  afterAll(() => kit?.dispose());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ARCHIVE_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function archiveHtml(twin: ArchiveTwin, rows: PublicEvent[]): Promise<string> {
    const fx = archiveReadFixture();
    fx.replaceRows(rows);
    const res =
      twin === "Hono"
        ? await app.request(new Request(`${ARCHIVE_ORIGIN}/events/past`), {}, fx.env)
        : await requestArchive(twin, "/events/past", fx.env, kit);
    expect(res.status).toBe(200);
    return res.text();
  }

  it.each(archiveTwins)(
    "RED (%s): archive card names the host inside schedule-info",
    async (twin: ArchiveTwin) => {
      const hosted = archiveRow(911, { title: "Twin hosted night", organizer_name: "Mara" });
      const html = await archiveHtml(twin, [hosted]);
      const card = cardBlock(html, hosted.eventKey);
      const host = hostInner(card);
      expect(
        host,
        `passing condition (${twin}): archive card carries Hosted by Mara`,
      ).not.toBeNull();
      expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}Mara`);
      expect(scheduleInfoBlock(card)!, `${twin} host lives in schedule-info`).toContain(
        `data-testid="${HOST_TESTID}"`,
      );
      expect(host!).not.toContain("<a");
      expect(host!).not.toContain("href");
      expect(card).toContain("schedule-date");
      expect(card).toContain("schedule-attendance");
    },
  );

  it.each(archiveTwins)(
    "CONTROL (%s): blank organizer renders no host node",
    async (twin: ArchiveTwin) => {
      const blank = archiveRow(912, { title: "Twin unhosted night", organizer_name: "  " });
      const html = await archiveHtml(twin, [blank]);
      const card = cardBlock(html, blank.eventKey);
      expect(hostInner(card)).toBeNull();
      expect(card).not.toContain(HOST_TESTID);
      expect(stripTags(card)).toContain("Twin unhosted night");
    },
  );

  it.each(archiveTwins)(
    "RED (%s): hostile organizer renders escaped",
    async (twin: ArchiveTwin) => {
      const row = archiveRow(913, { title: "Twin hostile night", organizer_name: HOSTILE });
      const html = await archiveHtml(twin, [row]);
      const card = cardBlock(html, row.eventKey);
      const host = hostInner(card);
      expect(host, `passing condition (${twin}): escaped hostile host`).not.toBeNull();
      expect(html).not.toContain(HOSTILE);
      expect(html).not.toContain("<img src=x");
      expect(unescapeHtml(host!).trim()).toBe(`${HOST_PREFIX}${HOSTILE}`);
    },
  );
});
