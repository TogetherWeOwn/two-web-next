/// <reference types="vite/client" />
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import usersMigration from "../drizzle/0000_init-users.sql?raw";
import type { JobsEnv } from "../src/env";
import { PRUNE_CRON } from "../src/jobs/constants";
import { handleScheduled } from "../src/jobs/worker";
import { createPostgresSessionStore, migrate, type Sql } from "../src/sessions";
import { seedAlertEmails } from "./helpers/alert-emails";
import { createJobsFixture } from "./helpers/jobs-db";
import { testDatabaseUrl } from "./helpers/member-data-db";
import {
  CALLERS,
  expectIssued,
  expectSentToJoin,
  identity,
  prepareSignin,
  priorSession,
  settledWithin,
  signinEnv,
  stubSigninDiscord,
} from "./helpers/signin-roster";
import { withKnownAccount } from "./helpers/known-roster";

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
    for (const statement of usersMigration.split("--> statement-breakpoint"))
      if (statement.trim()) await shared.unsafe(statement);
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

  it.each(["create", "replace"])("refuses %s when recording the sign-in fails", async (method) => {
    const store = createPostgresSessionStore(session as unknown as Sql);
    const { userId: owner, username } = identity("oauth");
    await seed(owner);
    const prior = method === "replace" ? await priorSession(store) : null;
    const invoke = await prepareSignin(
      "oauth",
      signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() }),
      prior?.cookie,
    );
    await shared`alter table account_retention add constraint reject_date check (false) not valid`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await invoke();
    expect(response.status).toBe(500);
    expect(response.headers.getSetCookie().some((c) => c.startsWith("__Host-two_session="))).toBe(
      false,
    );
    expect(await row(owner), "the roster refresh came first and stays").toMatchObject({
      username,
      member: true,
    });
    expect(await shared`select 1 from account_retention where user_id = ${owner}`).toHaveLength(0);
    expect(await shared`select 1 from web_sessions where user_id = ${owner}`).toHaveLength(0);
    if (prior) expect(await store.get(prior.hash)).not.toBeNull();
  });

  it.each(["create", "replace"])(
    "sends a first-time visitor to /join undated, where %s is refused when recording fails",
    async (method) => {
      const store = createPostgresSessionStore(session as unknown as Sql);
      const { userId: owner, username } = identity("join");
      const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: asSql() });
      const prior = method === "replace" ? await priorSession(store) : null;
      expectSentToJoin(await (await prepareSignin("oauth", env, prior?.cookie))());
      expect(await row(owner)).toBeUndefined();
      const dates = () => shared`select 1 from account_retention where user_id = ${owner}`;
      expect(await dates()).toHaveLength(0);

      await shared`alter table account_retention add constraint reject_date check (false) not valid`;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const refused = await (await prepareSignin("join", env, prior?.cookie))();
      expect(refused.status).toBe(500);
      expect(refused.headers.getSetCookie().join("\n")).not.toContain("__Host-two_session=");
      expect(await row(owner)).toMatchObject({ username, member: true });
      expect(await dates()).toHaveLength(0);
      expect(await shared`select 1 from web_sessions where user_id = ${owner}`).toHaveLength(0);
      if (prior) expect(await store.get(prior.hash)).not.toBeNull();

      await shared`alter table account_retention drop constraint reject_date`;
      await expectIssued(await (await prepareSignin("join", env, prior?.cookie))(), "join", store);
      expect(await dates()).toHaveLength(1);
    },
  );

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
            await session`select 1 from account_retention r join web_sessions s using (user_id)
            where r.user_id = ${expected.userId} and r.protected_at = s.created_at`,
          ).toHaveLength(1);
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
        // OAuth cannot tell whether the account exists, so Join asks first.
        if (caller === "oauth") expectSentToJoin(response!);
        else await expectIssued(response!, caller, store);
        expect(await row(expected.userId)).toMatchObject({ username: "Old name" });
        expect(closeShared).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          caller === "oauth" ? "account lookup timed out" : "roster upsert failed",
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
        signinEnv({ SESSION_STORE: store, ROSTER_STORE: withKnownAccount(asSql()) }),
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
      const env = signinEnv({
        SESSION_STORE: store,
        ROSTER_STORE: undefined,
        DATABASE_URL: url!.href,
      });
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

it.skipIf(!url)(
  "keeps account data after sweeping a session whose roster update failed",
  async () => {
    const { client: sql, schemaName, dispose } = await createJobsFixture(url!.href, { max: 3 });
    try {
      stubSigninDiscord();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const owner = identity("oauth").userId;
      await sql`insert into users (id, username, updated_at)
        values (${owner}, 'stale', '2020-01-01'), ('inactive', 'edited', now())`;
      await sql`insert into account_retention_start (started_at) values ('2020-01-01')`;
      await sql`insert into account_retention select id, '2020-01-01' from users`;
      await sql`insert into games (igdb_id, slug, name, fetched_at, stale_at)
        values (1, 'sample', 'Sample', now(), now() + interval '1 day')`;
      await sql`insert into member_game_lists
        (member_id, igdb_id, list, added_at, alert_below_cents, alert_discord, alert_set_at)
        select id, 1, 'wishlist', '2020-01-01', 100, true, '2020-01-01' from users`;
      await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region, added_at)
        select id, 1, 'steam', '1', 'us', '2020-01-01' from users`;
      await sql`insert into users (id, username) values ('unconfirmed', 'new')`;
      const confirmed = { confirmedAt: "2020-01-01", expiresAt: "2020-01-02" };
      await seedAlertEmails(sql, {
        confirmed: [
          { memberId: owner, ...confirmed },
          { memberId: "inactive", ...confirmed },
        ],
        unconfirmed: [{ memberId: "unconfirmed", expiresAt: "2020-01-02" }],
      });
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
      const starts = await sql`select created_at::text as at from web_sessions`;
      await sql`update web_sessions set expires_at = now() - interval '1 minute'`;
      const db = new URL(url!.href);
      db.searchParams.set("search_path", schemaName);
      const prune = (enabled: string) =>
        handleScheduled({ cron: PRUNE_CRON, scheduledTime: Date.now(), noRetry() {} }, {
          DATABASE_URL: db.href,
          ACCOUNT_GAME_RETENTION_ENABLED: enabled,
        } as JobsEnv);
      await prune("false");
      expect(await sql`select 1 from web_sessions`).toHaveLength(0);
      expect(
        await sql`select protected_at::text as at from account_retention where user_id = ${owner}`,
      ).toEqual(starts);
      expect(await sql`select 1 from member_game_editions`).toHaveLength(2);
      await prune("true");
      await prune("true");
      expect(
        await sql`select member_id = ${owner} as own, alert_below_cents from member_game_lists`,
      ).toEqual([{ own: true, alert_below_cents: 100 }]);
      expect(await sql`select member_id = ${owner} as own from member_game_editions`).toEqual([
        { own: true },
      ]);
      expect(
        await sql`select member_id = ${owner} as own from member_alert_emails order by own desc`,
        "the inactive member's address goes. The unconfirmed one stays, because it needs its own grant",
      ).toEqual([{ own: true }, { own: false }]);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await dispose();
    }
  },
);
