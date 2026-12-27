import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { events } from "../../src/db/admin-schema";
import type { Db } from "../../src/db/index";
import type { Env } from "../../src/env";
import type { PublicEvent } from "../../src/events/reads";

export const ARCHIVE_ORIGIN = "https://archive.example.test";
export const ARCHIVE_NOW = new Date("2030-06-15T12:00:00Z");
export const ARCHIVE_QUERY = "Raid  night";

export function archiveRow(id: number, overrides: Partial<PublicEvent> = {}): PublicEvent {
  const date = new Date("2020-01-01T20:00:00Z");
  return {
    id,
    icsSequence: 1n,
    syncRevision: 1,
    syncedRevision: 0,
    eventKey: `archive-match-${id}`,
    title: `${ARCHIVE_QUERY} ${id}`,
    game: null,
    description: null,
    startsAt: date,
    endsAt: new Date("2020-01-01T22:00:00Z"),
    timezone: "UTC",
    location: null,
    capacity: null,
    status: "past",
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
    createdAt: date,
    updatedAt: date,
    goingCount: 0,
    goingOccupancy: 0,
    ...overrides,
  };
}

export function archiveRows(): PublicEvent[] {
  return Array.from({ length: 25 }, (_, i) => {
    const n = i + 1;
    return [
      archiveRow(n * 2, {
        eventKey: `archive-match-${n}`,
        title: n === 3 ? `Other title ${n}` : `${ARCHIVE_QUERY} ${n}`,
        description: n === 3 ? `About ${ARCHIVE_QUERY}` : null,
        status: n % 2 === 0 ? "published" : "past",
      }),
      archiveRow(n * 2 + 1, {
        eventKey: `archive-other-${n}`,
        title: `Chess ${n}`,
        game: n === 2 ? ARCHIVE_QUERY : null,
      }),
    ];
  })
    .flat()
    .sort((a, b) => b.id - a.id);
}

export const firstMatchKeys = Array.from({ length: 20 }, (_, i) => `archive-match-${25 - i}`);
export const lastMatchKeys = [
  "archive-match-5",
  "archive-match-4",
  "archive-match-3",
  "archive-match-2",
  "archive-match-1",
];
export const eventKeys = (html: string): string[] =>
  [...html.matchAll(/data-event-key="([^"]+)"/g)].map((m) => m[1]!);

function linkLabel(fragment: string): string {
  const text: string[] = [];
  let cursor = 0;
  while (cursor < fragment.length) {
    const start = fragment.indexOf("<", cursor);
    if (start === -1) {
      text.push(fragment.slice(cursor));
      break;
    }
    text.push(fragment.slice(cursor, start));
    if (fragment.startsWith("<!--", start)) {
      const end = fragment.indexOf("-->", start + 4);
      if (end === -1) throw new Error("Incomplete archive link label fixture");
      cursor = end + 3;
      continue;
    }
    let quote = "";
    let end = start + 1;
    for (; end < fragment.length; end++) {
      const char = fragment[end];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
    }
    if (end === fragment.length) throw new Error("Incomplete archive link label fixture");
    cursor = end + 1;
  }
  return text.join("").trim();
}

export function linksIn(html: string): { url: URL; label: string; pager: boolean }[] {
  return [...html.matchAll(/<a\b([^>]*?)href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    url: new URL(m[2]!.replaceAll("&amp;", "&"), ARCHIVE_ORIGIN),
    label: linkLabel(m[4]!),
    pager: /\bdata-archive-page\b/.test(m[1]! + m[3]!),
  }));
}

export function archiveEnv(db: Db): Env {
  return {
    APP_URL: ARCHIVE_ORIGIN,
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    ADMIN_DB: db,
    DISCORD_INVITE_URL: "https://discord.gg/example",
    DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
  } as unknown as Env;
}

export function archiveReadFixture() {
  const statements: { sql: string; params: unknown[] }[] = [];
  let rows = archiveRows();
  const db = drizzle(async (sql, params) => {
    statements.push({ sql, params });
    if (sql.includes('from "rsvps"') || !sql.startsWith("select ")) return { rows: [] };
    if (!params.includes("past") && !sql.includes('"events"."ends_at" < '))
      return { rows: sql.startsWith("select count(*)") ? [[0]] : [] };
    const pattern = sql.toLowerCase().includes("ilike")
      ? params.find(
          (p): p is string => typeof p === "string" && p.startsWith("%") && p.endsWith("%"),
        )
      : undefined;
    const literal = pattern
      ?.slice(1, -1)
      .replace(/\\([\\%_])/g, "$1")
      .toLowerCase();
    const selected =
      literal === undefined
        ? rows
        : rows.filter((row) =>
            [row.title, row.description].some((value) => value?.toLowerCase().includes(literal)),
          );
    if (sql.startsWith("select count(*)")) return { rows: [[selected.length]] };
    const offset = sql.includes(" offset ") ? Number(params.at(-1)) : 0;
    const limit = Number(params.at(sql.includes(" offset ") ? -2 : -1));
    const columns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
    return {
      rows: selected.slice(offset, offset + limit).map((row) =>
        columns.map((key) => {
          const value = row[key];
          if (!(value instanceof Date)) return value;
          return Number.isFinite(value.getTime())
            ? value.toISOString()
            : "280000-06-01 20:00:00+00";
        }),
      ),
    };
  }) as unknown as Db;
  return {
    db,
    env: archiveEnv(db),
    statements,
    replaceRows: (next: PublicEvent[]) => {
      rows = next;
    },
  };
}
