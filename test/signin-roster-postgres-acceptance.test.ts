/// <reference types="vite/client" />
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import usersMigration from "../drizzle/0000_init-users.sql?raw";
import retentionMigration from "../drizzle/1060_account-retention.sql?raw";
import type { JobsEnv } from "../src/env";
import { PRUNE_CRON } from "../src/jobs/constants";
import { handleScheduled } from "../src/jobs/worker";
import { createPostgresSessionStore, migrate, type Sql } from "../src/sessions";
import { createJobsFixture } from "./helpers/jobs-db";
import { testDatabaseUrl } from "./helpers/member-data-db";
import {
  CALLERS,
  expectIssued,
  identity,
  prepareSignin,
  priorSession,
  settledWithin,
  signinEnv,
  stubSigninDiscord,
} from "./helpers/signin-roster";

const runtime = vi.hoisted(() => ({
  enabled: false,
  schema: "",
  name: "",
  clients: [] as { sql: postgres.Sql; ended: boolean }[],
}));
vi.mock("postgres", async (original) => {
  const real = (await original<{ default: typeof postgres }>()).default;
  return {
    default: (url: string, options: postgres.Options<Record<string, never>> = {}) => {
      if (!runtime.enabled) return real(url, options);
      const safe = testDatabaseUrl(url);
      const sql = real(url, {
        ...options,
        password: () => safe.password,
        onnotice: () => {},
        connection: {
          ...options.connection,
          search_path: runtime.schema,
          application_name: runtime.name,
        },
      });
      const entry = { sql, ended: false };
      const end = sql.end.bind(sql);
      sql.end = async (opts) => {
        await end(opts);
        entry.ended = true;
      };
      runtime.clients.push(entry);
      return sql;
    },
  };
});

const raw = process.env.DATABASE_URL;
const url = raw ? testDatabaseUrl(raw) : undefined;
const WAIT_MS = 5_000;

describe.skipIf(!url)("sign-in roster SQL lifecycle (isolated test DB)", () => {
  let schema: string;
  let name: string;
  let control: postgres.Sql;
  let holder: postgres.Sql;
  let shared: postgres.Sql;
  let session: postgres.Sql;
  let closeShared: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    schema = `roster_${randomUUID().replaceAll("-", "")}`;
    name = `${schema}_writer`;
    const options = {
      max: 1,
      connect_timeout: 3,
      prepare: false,
      fetch_types: false,
      password: () => url!.password,
      onnotice: () => {},
    };
    control = postgres(url!.href, options);
    await control.unsafe(`CREATE SCHEMA "${schema}"`);
    const connection = { search_path: schema, statement_timeout: 0, lock_timeout: 0 };
    holder = postgres(url!.href, { ...options, connection });
    shared = postgres(url!.href, {
      ...options,
      connection: { ...connection, application_name: name },
    });
    closeShared = vi.spyOn(shared, "end");
    session = postgres(url!.href, { ...options, connection });
    await migrate(session as unknown as Sql);
    for (const statement of `${usersMigration}--> statement-breakpoint${retentionMigration}`.split(
      "--> statement-breakpoint",
    ))
      if (statement.trim()) await shared.unsafe(statement.replaceAll('"public".', `"${schema}".`));
    runtime.schema = schema;
    runtime.name = `${name}_owned`;
    runtime.clients = [];
    stubSigninDiscord();
  });
  afterEach(async () => {
    runtime.enabled = false;
    if (control)
      await control`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND application_name IN (${name}, ${runtime.name})
      AND state = 'active'`;
    for (const entry of runtime.clients) await entry.sql.end({ timeout: 0 });
    await shared?.end({ timeout: 0 });
    await session?.end({ timeout: 0 });
    await holder?.end({ timeout: 0 });
    if (control) {
      try {
        await control.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await control.end({ timeout: 0 });
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function seed(id: string) {
    await shared`INSERT INTO users (id, username, avatar, member) VALUES (${id}, 'Old name', 'old-avatar', false)`;
  }
  async function row(id: string) {
    const [value] = await control.unsafe(
      `SELECT id, username, avatar, member FROM "${schema}".users WHERE id = $1`,
      [id],
    );
    return value;
  }
  async function settings() {
    const [value] = await shared`SELECT current_setting('statement_timeout') AS statement,
      current_setting('lock_timeout') AS lock, pg_backend_pid() AS pid`;
    return value;
  }
  async function active(writerName = name) {
    const [value] = await control`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${writerName}
      AND (state = 'active' OR state LIKE 'idle in transaction%')`;
    return Number(value!.n);
  }
  async function sawWait(event: "Lock" | "Timeout", writerName = name) {
    const until = performance.now() + 1500;
    do {
      const [value] = await control`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${writerName}
        AND state = 'active' AND wait_event_type = ${event}`;
      if (Number(value!.n) > 0) return true;
      await sleep(10);
    } while (performance.now() < until);
    return false;
  }
  const asSql = () => shared as unknown as Sql;

  it.each([
    ["create", null],
    ["create", "2025-06-01T12:00:00.000Z"],
    ["replace", null],
    ["replace", "2025-06-01T12:00:00.000Z"],
  ])("signs in with %s and leaves the date at %s", async (method, date) => {
    const store = createPostgresSessionStore(session as unknown as Sql);
    const prior = method === "replace" ? await priorSession(store) : null;
    const owner = identity("oauth").userId;
    if (date)
      await shared`insert into account_retention (user_id, protected_at) values (${owner}, ${date})`;
    // Any write to the table now fails, so a sign-in that still records would be refused.
    await shared`alter table account_retention add constraint reject_date check (false) not valid`;
    const invoke = await prepareSignin(
      "oauth",
      signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      prior?.cookie,
    );
    await expectIssued(await invoke(), "oauth", store);
    expect(await shared`select 1 from web_sessions where user_id = ${owner}`).toHaveLength(1);
    if (prior) expect(await store.get(prior.hash)).toBeNull();
    const dates = await shared`select user_id, protected_at::text as at from account_retention`;
    expect(dates.map((r) => [r.user_id, new Date(r.at).toISOString()])).toEqual(
      date ? [[owner, date]] : [],
    );
  });

  it.each(["create", "replace"])("refuses %s when saving the session fails", async (method) => {
    const store = createPostgresSessionStore(session as unknown as Sql);
    const prior = method === "replace" ? await priorSession(store) : null;
    const invoke = await prepareSignin(
      "oauth",
      signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      prior?.cookie,
    );
    await shared`alter table web_sessions add constraint reject_session check (false) not valid`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await invoke();
    expect(response.status).toBe(500);
    expect(response.headers.getSetCookie().some((c) => c.startsWith("__Host-two_session="))).toBe(
      false,
    );
    const owner = identity("oauth").userId;
    expect(await shared`select 1 from users where id = ${owner}`).toHaveLength(1);
    expect(await shared`select 1 from account_retention where user_id = ${owner}`).toHaveLength(0);
    expect(await shared`select 1 from web_sessions where user_id = ${owner}`).toHaveLength(0);
    if (prior) expect(await store.get(prior.hash)).not.toBeNull();
  });

  it.each(CALLERS)(
    "%s finishes and cancels the upsert while a users-row holder is still parked",
    async (caller) => {
      const expected = identity(caller);
      await seed(expected.userId);
      await shared.unsafe("SET statement_timeout = '27s'");
      await shared.unsafe("SET lock_timeout = '23s'");
      const before = await settings();
      const store = createPostgresSessionStore(session as unknown as Sql);
      const invoke = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let pending: Promise<Response> | undefined;
      try {
        await holder.begin(async (tx) => {
          await tx`SELECT id FROM users WHERE id = ${expected.userId} FOR UPDATE`;
          pending = invoke();
          expect(await sawWait("Lock"), "the real upsert must reach the held row").toBe(true);
          const response = await settledWithin(pending, WAIT_MS);
          expect(response, "sign-in still waited on the parked optional row lock").not.toBeNull();
          await expectIssued(response!, caller, store);
          expect(
            await session`select 1 from web_sessions where user_id = ${expected.userId}`,
          ).toHaveLength(1);
          expect(await session`select 1 from account_retention`).toHaveLength(0);
          expect(await active()).toBe(0);
          expect(await row(expected.userId)).toEqual({
            id: expected.userId,
            username: "Old name",
            avatar: "old-avatar",
            member: false,
          });
          expect(warn).toHaveBeenCalledWith(
            "roster upsert failed",
            expect.objectContaining({ request_id: response!.headers.get("X-Request-ID") }),
          );
          expect(closeShared).not.toHaveBeenCalled();
          expect(await settings()).toEqual(before);
        });
      } finally {
        if (pending) await pending;
      }
      expect(await row(expected.userId)).toMatchObject({ username: "Old name", member: false });
      const retry = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      await expectIssued(await retry(), caller, store);
      expect(await row(expected.userId)).toEqual({
        id: expected.userId,
        username: expected.username,
        avatar: expected.avatar,
        member: true,
      });
      expect(await settings()).toEqual(before);
    },
  );

  it.each(CALLERS)(
    "%s cancels an executing slow statement, not only lock waits",
    async (caller) => {
      const expected = identity(caller);
      await seed(expected.userId);
      const before = await settings();
      await shared.unsafe(`CREATE FUNCTION "${schema}".slow_roster() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(20); RETURN NEW; END $$`);
      await shared.unsafe(
        `CREATE TRIGGER slow_roster BEFORE INSERT OR UPDATE ON users FOR EACH ROW EXECUTE FUNCTION "${schema}".slow_roster()`,
      );
      const store = createPostgresSessionStore(session as unknown as Sql);
      const invoke = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const pending = invoke();
      try {
        expect(await sawWait("Timeout"), "the trigger must really enter pg_sleep").toBe(true);
        const response = await settledWithin(pending, WAIT_MS);
        expect(response, "executing optional SQL still withheld the sign-in").not.toBeNull();
        await expectIssued(response!, caller, store);
        expect(await active()).toBe(0);
        expect(await row(expected.userId)).toMatchObject({ username: "Old name", member: false });
        expect(closeShared).not.toHaveBeenCalled();
        expect(await settings()).toEqual(before);
        expect(warn).toHaveBeenCalledWith(
          "roster upsert failed",
          expect.objectContaining({ request_id: response!.headers.get("X-Request-ID") }),
        );
        await shared.unsafe("DROP TRIGGER slow_roster ON users");
        const retry = await prepareSignin(
          caller,
          signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
        );
        await expectIssued(await retry(), caller, store);
        expect(await row(expected.userId)).toMatchObject({
          username: expected.username,
          member: true,
        });
      } finally {
        if (await active())
          await control`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = ${name} AND state = 'active'`;
        await pending;
      }
    },
  );

  it.each(CALLERS)(
    "%s bounds connection acquisition and does not execute a stale queued write later",
    async (caller) => {
      const expected = identity(caller);
      await seed(expected.userId);
      await shared.unsafe("SET statement_timeout = '27s'");
      await shared.unsafe("SET lock_timeout = '23s'");
      const before = await settings();
      const store = createPostgresSessionStore(session as unknown as Sql);
      const invoke = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      const lease = await shared.reserve();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const pending = invoke();
      try {
        const response = await settledWithin(pending, WAIT_MS);
        expect(response, "optional connection acquisition still withheld sign-in").not.toBeNull();
        await expectIssued(response!, caller, store);
        expect(await row(expected.userId)).toMatchObject({ username: "Old name" });
        expect(closeShared).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          "roster upsert failed",
          expect.objectContaining({ request_id: response!.headers.get("X-Request-ID") }),
        );
      } finally {
        lease.release();
        await pending;
      }
      expect(await settings()).toEqual(before);
      expect(await row(expected.userId)).toMatchObject({ username: "Old name", member: false });
      const retry = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      await expectIssued(await retry(), caller, store);
      expect(await row(expected.userId)).toMatchObject({
        username: expected.username,
        member: true,
      });
    },
  );

  it.each(CALLERS)(
    "%s applies finite SQL settings only to the optional write and restores a reusable injected pool",
    async (caller) => {
      const expected = identity(caller);
      await shared.unsafe(`ALTER TABLE users ADD CONSTRAINT roster_scoped_bounds CHECK (
      current_setting('statement_timeout')::interval > interval '0 seconds' AND
      current_setting('statement_timeout')::interval <= interval '5 seconds' AND
      current_setting('lock_timeout')::interval > interval '0 seconds' AND
      current_setting('lock_timeout')::interval <= interval '5 seconds')`);
      const before = await settings();
      const store = createPostgresSessionStore(session as unknown as Sql);
      const invoke = await prepareSignin(
        caller,
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expectIssued(await invoke(), caller, store);
      expect(
        await row(expected.userId),
        "the healthy SQL write needs effective database-owned bounds",
      ).toEqual({
        id: expected.userId,
        username: expected.username,
        avatar: expected.avatar,
        member: true,
      });
      const unexpected = warn.mock.calls.filter(
        ([msg]) => msg !== "Throttle store unavailable; allowing the request.",
      );
      expect(unexpected).toEqual([]);
      expect(closeShared).not.toHaveBeenCalled();
      expect(await settings()).toEqual(before);
    },
  );

  it.each(CALLERS)(
    "%s preserves healthy refresh and immediate SQL failure on the same shared connection",
    async (caller) => {
      const expected = identity(caller);
      await seed(expected.userId);
      await shared.unsafe("SET statement_timeout = '27s'");
      await shared.unsafe("SET lock_timeout = '23s'");
      const before = await settings();
      const store = createPostgresSessionStore(session as unknown as Sql);
      const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() });
      const invoke = await prepareSignin(caller, env);
      await expectIssued(await invoke(), caller, store);
      expect(await row(expected.userId)).toEqual({
        id: expected.userId,
        username: expected.username,
        avatar: expected.avatar,
        member: true,
      });
      expect(await settings()).toEqual(before);
      await shared.unsafe(
        "ALTER TABLE users ADD CONSTRAINT refuse_roster CHECK (username = 'fixture-only') NOT VALID",
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const reject = await prepareSignin(caller, env);
      await expectIssued(await reject(), caller, store);
      expect(warn).toHaveBeenCalledWith("roster upsert failed", expect.any(Object));
      expect(closeShared).not.toHaveBeenCalled();
      expect(await settings()).toEqual(before);
      await shared.unsafe("ALTER TABLE users DROP CONSTRAINT refuse_roster");
      const retry = await prepareSignin(caller, env);
      await expectIssued(await retry(), caller, store);
      expect(await settings()).toEqual(before);
    },
  );

  it.each(["healthy", "reject", "locked"] as const)(
    "settles the runtime-owned roster client on %s without touching session storage",
    async (mode) => {
      const caller = "qa";
      const expected = identity(caller);
      await seed(expected.userId);
      if (mode === "reject")
        await shared.unsafe(
          "ALTER TABLE users ADD CONSTRAINT refuse_roster CHECK (false) NOT VALID",
        );
      const store = createPostgresSessionStore(session as unknown as Sql);
      const env = signinEnv({ SESSION_STORE: store, DATABASE_URL: url!.href });
      const invoke = await prepareSignin(caller, env);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      runtime.enabled = true;
      let pending: Promise<Response> | undefined;
      const check = async () => {
        pending = invoke();
        if (mode === "locked") expect(await sawWait("Lock", runtime.name)).toBe(true);
        const response = await settledWithin(pending, WAIT_MS);
        expect(
          response,
          "a runtime-owned optional client must not withhold issuance",
        ).not.toBeNull();
        await expectIssued(response!, caller, store);
        expect(runtime.clients).toHaveLength(1);
        expect(
          runtime.clients[0]!.ended,
          "the request must settle its owned client, not rely on idle reaping",
        ).toBe(true);
        expect(await active(runtime.name)).toBe(0);
        expect(await row(expected.userId)).toMatchObject({
          username: mode === "healthy" ? expected.username : "Old name",
        });
      };
      try {
        if (mode === "locked")
          await holder.begin(async (tx) => {
            await tx`SELECT id FROM users WHERE id = ${expected.userId} FOR UPDATE`;
            await check();
          });
        else await check();
      } finally {
        runtime.enabled = false;
        if (pending) await pending;
      }
      expect(closeShared).not.toHaveBeenCalled();
    },
  );
});

const DATES = {
  old: "2020-01-01T00:00:00.000Z",
  recent: new Date(Date.now() - 86_400_000).toISOString(),
};

// Sign-in records no date here, so a member who just signed in with an old date looks inactive.
// The recorded interruption is what protects them if cleanup is ever turned on.
it.skipIf(!url).each([
  { start: "interrupted", dated: "old", kept: ["member", "inactive"] },
  { start: "running", dated: "old", kept: [] },
  { start: "running", dated: "recent", kept: ["member"] },
] as const)(
  "after a sign-in with the start $start and an earlier $dated date, cleanup keeps the saves of $kept",
  async ({ start, dated, kept }) => {
    const { client: sql, schemaName, dispose } = await createJobsFixture(url!.href, { max: 3 });
    try {
      stubSigninDiscord();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const owner = identity("oauth").userId;
      await sql`insert into users (id, username, updated_at)
        values (${owner}, 'stale', '2020-01-01'), ('inactive', 'edited', now())`;
      await sql`insert into account_retention_start (started_at) values ('2020-01-01')`;
      await sql`insert into account_retention (user_id, protected_at)
        values (${owner}, ${DATES[dated]}), ('inactive', ${DATES.old})`;
      await sql`insert into games (igdb_id, slug, name, fetched_at, stale_at)
        values (1, 'sample', 'Sample', now(), now() + interval '1 day')`;
      await sql`insert into member_game_lists
        (member_id, igdb_id, list, added_at, alert_below_cents, alert_discord, alert_set_at)
        select id, 1, 'wishlist', '2020-01-01', 100, true, '2020-01-01' from users`;
      await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region, added_at)
        select id, 1, 'steam', '1', 'us', '2020-01-01' from users`;
      await sql`insert into member_alert_emails (member_id, address, confirmed_at, expires_at)
        select id, 'fixture@example.invalid', '2020-01-01', '2020-01-02' from users`;
      const store = createPostgresSessionStore(sql as unknown as Sql);
      const invoke = await prepareSignin(
        "oauth",
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: sql }),
      );
      await sql.begin(async (tx) => {
        await tx`select id from users where id = ${owner} for update`;
        await expectIssued(await invoke(), "oauth", store);
        expect(warn).toHaveBeenCalledWith("roster upsert failed", expect.anything());
      });
      expect(await sql`select 1 from web_sessions`).toHaveLength(1);
      if (start === "interrupted")
        await sql`update account_retention_start set interrupted_at = now()`;
      await sql`update web_sessions set expires_at = now() - interval '1 minute'`;
      const db = new URL(url!.href);
      db.searchParams.set("search_path", schemaName);
      const prune = (enabled: string) =>
        handleScheduled({ cron: PRUNE_CRON, scheduledTime: Date.now(), noRetry() {} }, {
          DATABASE_URL: db.href,
          ACCOUNT_GAME_RETENTION_ENABLED: enabled,
        } as JobsEnv);
      const expectKept = async (members: readonly string[]) => {
        const ids = members.map((name) => (name === "member" ? owner : name)).sort();
        const held = (rows: Record<string, unknown>[]) => rows.map((r) => r.member_id).sort();
        expect(
          held(await sql`select member_id from member_game_lists where alert_below_cents = 100`),
        ).toEqual(ids);
        expect(held(await sql`select member_id from member_game_editions`)).toEqual(ids);
        expect(held(await sql`select member_id from member_alert_emails`)).toEqual(ids);
        const dates = await sql`select user_id, protected_at::text as at from account_retention`;
        expect(
          Object.fromEntries(dates.map((r) => [r.user_id, new Date(r.at).toISOString()])),
        ).toEqual({ [owner]: DATES[dated], inactive: DATES.old });
      };
      await prune("false");
      expect(await sql`select 1 from web_sessions`).toHaveLength(0);
      await expectKept(["member", "inactive"]);
      await prune("true");
      await prune("true");
      await expectKept(kept);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await dispose();
    }
  },
);
