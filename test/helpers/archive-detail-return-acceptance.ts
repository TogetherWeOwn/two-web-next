import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { serializeSigned } from "./signed-cookie.mjs";
import { events } from "../../src/db/admin-schema";
import type { Db } from "../../src/db/index";
import type { Env } from "../../src/env";
import type { PublicEvent } from "../../src/events/reads";
import { createMemorySessionStore, hashToken, newSessionToken } from "../../src/sessions";
import { siteApp } from "./site-app";
import { ARCHIVE_ORIGIN, archiveReadFixture, archiveRow } from "./past-archive-search-acceptance";

export const QUERY = 'Raid 🌌 "night" & <crew>';
export const RAW_QUERY = ` \0${QUERY}  `;
export const VIEWER = "100000000000000001";
export const eventKey = (id: number) => `01ARZ3NDEKTSV4RRFFQ69G${String(id).padStart(4, "0")}`;
export const DETAIL_PATH = `/e/${eventKey(5)}`;
export const attendeeId = (id: number) => `400000000000${String(id).padStart(6, "0")}`;
const SECRET = "test-session-secret-at-least-32-bytes-long";
const rows = () =>
  Array.from({ length: 25 }, (_, i) =>
    archiveRow(25 - i, {
      eventKey: eventKey(25 - i),
      title: `${QUERY} ${25 - i}`,
      goingCount: 205,
      goingOccupancy: 205,
    }),
  );

type Viewer = "guest" | "member" | "outsider" | "moderator";
const sessionFor = (viewer: Viewer) =>
  viewer === "guest"
    ? null
    : {
        userId: VIEWER,
        username: "archive-member",
        avatar: null,
        member: viewer !== "outsider",
        moderator: viewer === "moderator",
      };

export function returnFixture() {
  const archive = archiveReadFixture();
  archive.replaceRows(rows());
  let event: PublicEvent | null = rows().find((r) => r.id === 5)!;
  const columns = Object.keys(getTableColumns(events)) as (keyof typeof events.$inferSelect)[];
  const statements: { sql: string; params: unknown[] }[] = [];
  const attendees = Array.from({ length: 205 }, (_, i) => [attendeeId(i), `return-attendee-${i}`]);
  const db = drizzle(async (sql, params) => {
    statements.push({ sql, params });
    if (sql.startsWith('select "users"."id", "users"."username"')) {
      const offset = sql.includes(" offset ") ? Number(params.at(-1)) : 0;
      const limit = Number(params.at(sql.includes(" offset ") ? -2 : -1));
      return { rows: attendees.slice(offset, offset + limit) };
    }
    if (sql.includes('from "rsvps"'))
      return { rows: sql.includes("count(*)") && event ? [[event.id, 205]] : [] };
    if (sql.includes('"event_key" =')) {
      return {
        rows:
          event && params.includes(event.eventKey)
            ? [
                columns.map((key) =>
                  event![key] instanceof Date ? (event![key] as Date).toISOString() : event![key],
                ),
              ]
            : [],
      };
    }
    return { rows: [] };
  }) as unknown as Db;
  const sessions = createMemorySessionStore();
  const env = {
    ...archive.env,
    ADMIN_DB: db,
    SESSION_STORE: sessions,
    SESSION_SECRET: SECRET,
  } as unknown as Env;
  return {
    statements,
    archive(path: string, enhanced = false) {
      return siteApp.request(
        path,
        enhanced ? { headers: { accept: "text/html" } } : {},
        archive.env,
      );
    },
    setArchiveQuery(query: string) {
      archive.replaceRows(rows().map((row) => ({ ...row, title: `${query} ${row.id}` })));
    },
    setEvent(over: Partial<PublicEvent> | null) {
      event = over === null ? null : { ...rows().find((r) => r.id === 5)!, ...over };
    },
    async detail(url: URL, viewer: Viewer = "guest") {
      const session = sessionFor(viewer);
      const headers = new Headers();
      if (session) {
        const token = newSessionToken();
        await sessions.create({
          ...session,
          tokenHash: await hashToken(token),
          expiresAt: new Date(Date.now() + 3600_000),
        });
        headers.set(
          "cookie",
          (
            await serializeSigned("__Host-two_session", token, SECRET, {
              path: "/",
              secure: true,
              httpOnly: true,
              sameSite: "Lax",
            })
          ).split(";")[0]!,
        );
      }
      return siteApp.request(url, { headers }, env);
    },
  };
}

export { ARCHIVE_ORIGIN };
