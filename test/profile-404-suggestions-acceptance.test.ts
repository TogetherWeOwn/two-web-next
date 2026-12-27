import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvWithAdminDb } from "../src/admin/db";
import type { Db } from "../src/db/index";
import { NOT_FOUND_SUGGESTIONS_TTL_MS } from "../src/not-found-suggestions";
import { profilePages } from "./helpers/profiles-app";
import { createMemoryProfileStore } from "../src/profiles/store";
import { createMemorySessionStore } from "../src/sessions";
import siteApp from "./helpers/site-app";
import { cookieFor, env, MEMBER, MODERATOR } from "./helpers/member-data";

const T0 = Date.parse("2026-10-02T12:00:00Z");

const BAD_SNOWFLAKE = "/members/not-a-snowflake";
const UNKNOWN_MEMBER = "/members/999999999999999999";

type Row = { key: string; title: string };
const row = (key: string): Row => ({ key, title: `Event ${key}` });

function suggestionsDb(initial: Row[]) {
  const state = { rows: initial };
  const db = drizzle(async (sql: string) => ({
    rows: sql.includes('from "events"')
      ? state.rows.map((r) => [r.key, r.title, "2026-10-03T18:00:00Z", null])
      : [],
  }));
  const transaction = vi.fn(async (fn: (tx: Db) => Promise<unknown>) => fn(db as unknown as Db));
  Object.assign(db, { transaction });
  return { db: db as unknown as Db, state, transaction };
}

function harness(suggestions: Row[]) {
  const sessions = createMemorySessionStore();
  const store = createMemoryProfileStore([
    {
      id: MEMBER.userId,
      username: MEMBER.username,
      avatar: null,
      bio: null,
      games: [],
      timezone: null,
    },
  ]);
  const accessLog = vi.fn(async () => false);
  const app = profilePages({
    sessionStore: sessions,
    store,
    stats: async () => null,
    accessLog,
  });
  const { db, state, transaction } = suggestionsDb(suggestions);
  const envWithDb = { ...env, ADMIN_DB: db } as EnvWithAdminDb;
  return { app, sessions, accessLog, envWithDb, state, transaction };
}

async function public404(envWithDb: EnvWithAdminDb, path: string) {
  const res = await siteApp.request(path, {}, envWithDb);
  expect(res.status).toBe(404);
  const html = await res.text();
  expect(html).toContain("We cannot find that page");
  expect(html).toContain("Happening soon");
  expect(html).toContain('href="/events" data-testid="error-all-events"');
  expect(html).toContain('action="/events" method="get" role="search"');
  return html;
}

async function member404(
  app: ReturnType<typeof profilePages>,
  path: string,
  cookie: string,
  envWithDb: EnvWithAdminDb,
) {
  const res = await app.request(path, { headers: { cookie } }, envWithDb);
  const html = await res.text();
  expect(res.status, path).toBe(404);
  expect(res.headers.get("cache-control"), path).toBe("private, no-store");
  expect(html, path).toContain("We cannot find that page");
  expect(html, path).toContain('content="noindex, nofollow"');
  expect(html, path).toContain('action="/events" method="get" role="search"');
  expect(html, path).toContain('href="/events" data-testid="error-all-events"');
  expect(html, path).not.toContain('data-testid="error-event-suggestions"');
  expect(html, path).not.toContain('data-testid="error-events-empty"');
  expect(suggested(html)).toEqual([]);
  return html;
}

const suggested = (html: string): string[] =>
  [...html.matchAll(/href="\/e\/([^"]+)" data-testid="error-event-suggestion"/g)].map((m) => m[1]!);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("public member directory and private profile 404s", () => {
  it.each([BAD_SNOWFLAKE, UNKNOWN_MEMBER])(
    "%s offers event search without reading or showing the public suggestions",
    async (path) => {
      const { app, sessions, accessLog, envWithDb, transaction } = harness([
        row("game-night"),
        row("quiz"),
      ]);
      expect(suggested(await public404(envWithDb, "/lost/link"))).toEqual(["game-night", "quiz"]);
      await member404(app, path, await cookieFor(sessions, MEMBER), envWithDb);
      expect(transaction).toHaveBeenCalledOnce();
      expect(accessLog).not.toHaveBeenCalled();
    },
  );

  it("only the public 404 fills the snapshot across both paths and viewers", async () => {
    const { app, sessions, envWithDb, transaction } = harness([row("game-night")]);
    for (const actor of [MEMBER, MODERATOR]) {
      const cookie = await cookieFor(sessions, actor);
      for (const path of [BAD_SNOWFLAKE, UNKNOWN_MEMBER]) {
        await member404(app, path, cookie, envWithDb);
      }
    }
    expect(transaction).not.toHaveBeenCalled();
    for (const path of ["/members", "/members/"]) {
      const html = await public404(envWithDb, path);
      expect(suggested(html)).toEqual(["game-night"]);
      expect(html).not.toContain('data-testid="error-events-empty"');
    }
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("the public directory 404 refreshes the shared snapshot only after its TTL", async () => {
    const { envWithDb, state, transaction } = harness([row("before")]);
    expect(suggested(await public404(envWithDb, "/lost/link"))).toEqual(["before"]);
    state.rows = [row("after")];
    vi.setSystemTime(T0 + NOT_FOUND_SUGGESTIONS_TTL_MS - 1);
    expect(suggested(await public404(envWithDb, "/members"))).toEqual(["before"]);
    expect(transaction).toHaveBeenCalledOnce();
    vi.setSystemTime(T0 + NOT_FOUND_SUGGESTIONS_TTL_MS);
    expect(suggested(await public404(envWithDb, "/members/"))).toEqual(["after"]);
    expect(suggested(await public404(envWithDb, "/members"))).toEqual(["after"]);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it.each(["/members", "/members/"])(
    "%s renders the empty-calendar fallback when no events exist",
    async (path) => {
      const { envWithDb } = harness([]);
      const html = await public404(envWithDb, path);
      expect(suggested(html)).toEqual([]);
      expect(html).toContain('data-testid="error-events-empty"');
      expect(html).toContain("Nothing is on the calendar right now — check back soon.");
    },
  );

  it.each(["/members", "/members/"])(
    "%s keeps a 404 with event search and no private details when the snapshot fill fails",
    async (path) => {
      const { envWithDb, transaction } = harness([row("game-night")]);
      transaction.mockRejectedValueOnce(new Error("private database failure"));
      const html = await public404(envWithDb, path);
      expect(suggested(html)).toEqual([]);
      expect(html).toContain('data-testid="error-events-empty"');
      expect(html).not.toContain("private database failure");
    },
  );

  it("live profiles still render 200 with no error shell", async () => {
    const { app, sessions, envWithDb } = harness([row("game-night")]);
    const res = await app.request(
      `/members/${MEMBER.userId}`,
      { headers: { cookie: await cookieFor(sessions, MEMBER) } },
      envWithDb,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(MEMBER.username);
    expect(html).not.toContain("We cannot find that page");
    expect(html).not.toContain('data-testid="error-events-search"');
  });
});
