import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type postgres from "postgres";
import {
  createMemorySessionStore,
  createPostgresSessionStore,
  hashToken,
  migrate,
  newSessionToken,
  REVOKE_ALL_EXCEPT,
  type SessionStore,
  type Sql,
} from "../src/sessions";
import { signOut } from "../src/auth/sign-out";
import { withPerRequestStatementBound } from "../src/db/connection";
import type { Env } from "../src/env";
import { signedCookieHeader } from "../src/http/signed-cookie";
import { SESSION_COOKIE } from "../src/session-cookie";
import { createJobsFixture, type JobsFixture } from "./helpers/jobs-db";

const url = process.env.DATABASE_URL;
const session = (tokenHash: string) => ({
  tokenHash,
  userId: "rotation-test-user",
  username: "Rotation fixture",
  avatar: null,
  member: true,
  moderator: false,
  expiresAt: new Date(Date.now() + 3600_000),
});

type Harness = { store: SessionStore; expire: (hash: string) => Promise<void> };

function eligibilityContract(make: () => Harness) {
  it("refuses get -> committed revoke -> rotate without minting a replacement", async () => {
    const { store } = make();
    const source = session("revoke-source");
    await store.create(source);
    expect(await store.get(source.tokenHash)).not.toBeNull();
    await store.revoke(source.tokenHash);
    expect(await store.rotate(source.tokenHash, session("revoke-replacement"))).toBe(false);
    expect(await store.get(source.tokenHash)).toBeNull();
    expect(await store.get("revoke-replacement")).toBeNull();
  });

  it("refuses a session that expires between get and rotate", async () => {
    const { store, expire } = make();
    const source = session("expiry-source");
    await store.create(source);
    expect(await store.get(source.tokenHash)).not.toBeNull();
    await expire(source.tokenHash);
    expect(await store.rotate(source.tokenHash, session("expiry-replacement"))).toBe(false);
    expect(await store.get(source.tokenHash)).toBeNull();
    expect(await store.get("expiry-replacement")).toBeNull();
  });

  it.each(["revoked", "expired"])("refuses a %s same-hash rotation", async (state) => {
    const { store, expire } = make();
    const source = session("same-hash-source");
    await store.create(source);
    if (state === "revoked") await store.revoke(source.tokenHash);
    else await expire(source.tokenHash);
    expect(await store.rotate(source.tokenHash, { ...source, moderator: true })).toBe(false);
    expect(await store.get(source.tokenHash)).toBeNull();
  });

  it("accepts active rotation and rejects old-token replay and unknown sources", async () => {
    const { store } = make();
    const source = session("active-source");
    await store.create(source);
    expect(await store.rotate(source.tokenHash, source)).toBe(true);
    expect(await store.rotate(source.tokenHash, session("active-replacement"))).toBe(true);
    expect(await store.get(source.tokenHash)).toMatchObject({ userId: source.userId });
    expect(await store.get("active-replacement")).toMatchObject({ userId: source.userId });
    expect(await store.rotate(source.tokenHash, session("replay-replacement"))).toBe(false);
    expect(await store.get("replay-replacement")).toBeNull();
    expect(await store.rotate("missing", session("missing"))).toBe(false);
    await store.revoke("active-replacement");
    expect(await store.get(source.tokenHash)).toBeNull();
    expect(await store.get("active-replacement")).toBeNull();
  });

  it("allows only one concurrent rotation to mint a replacement", async () => {
    const { store } = make();
    const source = session("concurrent-source");
    await store.create(source);
    const replacements = [session("winner-a"), session("winner-b")];
    const results = await Promise.all(replacements.map((r) => store.rotate(source.tokenHash, r)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.get(source.tokenHash)).toMatchObject({ userId: source.userId });
    for (const [i, replacement] of replacements.entries()) {
      expect(Boolean(await store.get(replacement.tokenHash))).toBe(results[i]);
    }
    const winner = replacements[results.indexOf(true)]!;
    await store.revoke(winner.tokenHash);
    expect(await store.get(source.tokenHash)).toBeNull();
  });
}

describe("memory rotation eligibility", () => {
  let now: number;
  let store: SessionStore;
  beforeEach(() => {
    now = Date.now();
    store = createMemorySessionStore(() => now);
  });
  eligibilityContract(() => ({
    store,
    expire: async () => {
      now = Date.now() + 3600_000;
    },
  }));
});

describe.skipIf(!url)("postgres rotation eligibility", () => {
  let fixture: JobsFixture | undefined;
  let sql: postgres.Sql;
  let store: SessionStore;
  beforeAll(async () => {
    fixture = await createJobsFixture(url!, { max: 4 });
    sql = fixture.client;
    await migrate(sql as unknown as Sql);
    store = createPostgresSessionStore(sql as unknown as Sql);
  });
  beforeEach(async () => {
    await sql`delete from web_session_grace`;
    await sql`delete from web_sessions`;
  });
  afterAll(async () => {
    await fixture?.dispose();
  });
  eligibilityContract(() => ({
    store,
    expire: async (hash) => {
      await sql`update web_sessions set expires_at = clock_timestamp() - interval '1 second'
        where token_hash = ${hash}`;
    },
  }));

  it("keeps an active same-hash rotation a no-op", async () => {
    const source = session("no-op-source");
    await store.create(source);
    const before = await sql`select * from web_sessions where token_hash = ${source.tokenHash}`;
    expect(
      await store.rotate(source.tokenHash, {
        ...source,
        moderator: true,
        expiresAt: new Date(source.expiresAt.getTime() + 3600_000),
      }),
    ).toBe(true);
    expect(await sql`select * from web_sessions where token_hash = ${source.tokenHash}`).toEqual(
      before,
    );
  });

  async function waitForBlocked(blocker: number) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const rows = await sql`select pid from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and ${blocker} = any(pg_blocking_pids(pid))`;
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("rotation did not reach the held row lock");
  }

  it.each([false, true])(
    "refuses committed revocation after a row-lock wait (same hash: %s)",
    async (sameHash) => {
      const source = session("locked-revoke-source");
      const replacement = session(sameHash ? source.tokenHash : "locked-revoke-replacement");
      await store.create(source);
      expect(await store.get(source.tokenHash)).not.toBeNull();
      let rotation: Promise<boolean> | undefined;
      try {
        await sql.begin(async (tx) => {
          const [holder] = await tx`select pg_backend_pid() as pid`;
          await tx`select token_hash from web_sessions where token_hash = ${source.tokenHash} for update`;
          rotation = store.rotate(source.tokenHash, replacement);
          await waitForBlocked(holder!.pid);
          await createPostgresSessionStore(tx as unknown as Sql).revoke(source.tokenHash);
        });
        expect(await rotation).toBe(false);
        expect(await store.get(replacement.tokenHash)).toBeNull();
        const rows = await sql`select token_hash, revoked_at from web_sessions`;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          token_hash: source.tokenHash,
          revoked_at: expect.any(Date),
        });
      } finally {
        await rotation;
      }
    },
  );

  it.each([
    ["sign out everywhere", REVOKE_ALL_EXCEPT],
    ["a new sign-in", "new-sign-in"],
  ])("%s also ends a session that a page load is rotating", async (_name, kept) => {
    const source = session("swept-source");
    const other = { ...session("other-member"), userId: "another-member" };
    await store.create(source);
    await store.create(session("new-sign-in"));
    await store.create(other);
    let sweep: Promise<void> | undefined;
    await sql.begin(async (tx) => {
      const [holder] = await tx`select pg_backend_pid() as pid`;
      const rotating = createPostgresSessionStore(tx as unknown as Sql);
      expect(await rotating.rotate(source.tokenHash, session("swept-successor"))).toBe(true);
      sweep = store.revokeUserSessions(source.userId, kept);
      await waitForBlocked(holder!.pid);
    });
    await sweep;
    expect(await store.get("swept-successor")).toBeNull();
    expect(await store.get(source.tokenHash)).toBeNull();
    expect(Boolean(await store.get("new-sign-in"))).toBe(kept === "new-sign-in");
    expect(await store.get(other.tokenHash)).not.toBeNull();
  });

  it("a sign-out that fails halfway keeps the caller signed in, so a retry ends every device", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bounded = createPostgresSessionStore(withPerRequestStatementBound(sql as unknown as Sql));
    const env = { SESSION_SECRET: "test-session-secret-at-least-32-bytes-long" } as Env;
    const token = newSessionToken();
    const mine = await hashToken(token);
    await store.create(session(mine));
    await store.create(session("phone"));
    const cookie = (await signedCookieHeader(SESSION_COOKIE, token, env.SESSION_SECRET)).split(";");
    const press = () =>
      signOut(
        new Request("https://next.example.test/logout/everywhere", {
          method: "POST",
          headers: { cookie: cookie[0]!, accept: "application/json" },
        }),
        env,
        async () => bounded,
        "/logout/everywhere",
      );
    // Only the pass that reaches the rotated session fails.
    await sql.unsafe(`create function fail_sweep() returns trigger language plpgsql as
      $$ begin raise exception 'synthetic failure'; end $$`);
    await sql.unsafe(`create trigger fail_sweep before update on web_sessions for each row
      when (old.token_hash = 'phone-rotated') execute function fail_sweep()`);
    try {
      let first: Promise<Response> | undefined;
      await sql.begin(async (tx) => {
        const [holder] = await tx`select pg_backend_pid() as pid`;
        const rotating = createPostgresSessionStore(tx as unknown as Sql);
        expect(await rotating.rotate("phone", session("phone-rotated"))).toBe(true);
        first = press();
        await waitForBlocked(holder!.pid);
      });
      expect((await first!).status).toBe(503);
      expect(await store.get(mine)).not.toBeNull();
      expect(await store.get("phone-rotated")).not.toBeNull();
    } finally {
      await sql.unsafe("drop function fail_sweep() cascade");
      vi.restoreAllMocks();
    }
    expect((await press()).status).toBe(303);
    expect(await store.get(mine)).toBeNull();
    expect(await store.get("phone-rotated")).toBeNull();
  });

  it("answers signed out to both concurrent sign-out-everywhere requests without 503", async () => {
    const bounded = createPostgresSessionStore(withPerRequestStatementBound(sql as unknown as Sql));
    const env = { SESSION_SECRET: "test-session-secret-at-least-32-bytes-long" } as Env;
    const press = (cookie: string) =>
      signOut(
        new Request("https://next.example.test/logout/everywhere", {
          method: "POST",
          headers: { cookie, accept: "application/json" },
        }),
        env,
        async () => bounded,
        "/logout/everywhere",
      );

    for (let run = 0; run < 20; run++) {
      const tokens = [newSessionToken(), newSessionToken(), newSessionToken(), newSessionToken()];
      const hashes = await Promise.all(tokens.map(hashToken));
      for (const h of hashes) await store.create(session(h));
      const [cookieA, cookieB] = await Promise.all(
        tokens
          .slice(0, 2)
          .map(
            async (t) =>
              (await signedCookieHeader(SESSION_COOKIE, t, env.SESSION_SECRET)).split(";")[0]!,
          ),
      );
      const [resA, resB] = await Promise.all([press(cookieA!), press(cookieB!)]);
      expect([resA.status, resB.status]).toEqual([303, 303]);
      const locations = [resA.headers.get("location"), resB.headers.get("location")];
      expect(locations).toContain("/");
      for (const loc of locations) {
        expect(["/", "/?n=signout_incomplete"]).toContain(loc);
      }
      for (const h of hashes) expect(await store.get(h)).toBeNull();
    }

    // When both requests pass store.get() before either sweep commits, both redirect strictly to "/".
    const tokens = [newSessionToken(), newSessionToken(), newSessionToken()];
    const hashes = await Promise.all(tokens.map(hashToken));
    for (const h of hashes) await store.create(session(h));
    const [cookieA, cookieB] = await Promise.all(
      tokens
        .slice(0, 2)
        .map(
          async (t) =>
            (await signedCookieHeader(SESSION_COOKIE, t, env.SESSION_SECRET)).split(";")[0]!,
        ),
    );
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const synchronizedStore: SessionStore = {
      ...bounded,
      async get(hash) {
        const found = await bounded.get(hash);
        if (++arrived === 2) release();
        await gate;
        return found;
      },
    };
    const pressSync = (cookie: string) =>
      signOut(
        new Request("https://next.example.test/logout/everywhere", {
          method: "POST",
          headers: { cookie, accept: "application/json" },
        }),
        env,
        async () => synchronizedStore,
        "/logout/everywhere",
      );
    const [syncA, syncB] = await Promise.all([pressSync(cookieA!), pressSync(cookieB!)]);
    expect([syncA.status, syncB.status]).toEqual([303, 303]);
    expect([syncA.headers.get("location"), syncB.headers.get("location")]).toEqual(["/", "/"]);
    for (const h of hashes) expect(await store.get(h)).toBeNull();
  }, 15_000);

  it("does not deadlock with a page load that rotates an already rotated session", async () => {
    await store.create(session("chain-0"));
    expect(await store.rotate("chain-0", session("chain-1"))).toBe(true);
    let sweep: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      const [holder] = await tx`select pg_backend_pid() as pid`;
      // The two locks of a rotation, in its order: the session, then its grace row.
      await tx`select 1 from web_sessions where token_hash = 'chain-1' for update`;
      sweep = store.revokeUserSessions("rotation-test-user", REVOKE_ALL_EXCEPT).catch((e) => e);
      await waitForBlocked(holder!.pid);
      await tx`delete from web_session_grace where successor_hash = 'chain-1'`;
    });
    expect(await sweep).toBeUndefined();
    expect(await store.get("chain-1")).toBeNull();
  });

  it("a sweep that repeats leaves a newer sign-in alone, also after it rotates", async () => {
    await store.create(session("old-device"));
    await store.create(session("older-sign-in"));
    let sweep: Promise<void> | undefined;
    await sql.begin(async (tx) => {
      const [holder] = await tx`select pg_backend_pid() as pid`;
      const rotating = createPostgresSessionStore(tx as unknown as Sql);
      expect(await rotating.rotate("old-device", session("old-device-rotated"))).toBe(true);
      sweep = store.revokeUserSessions("rotation-test-user", "older-sign-in");
      await waitForBlocked(holder!.pid);
      await store.create(session("newer-sign-in"));
      expect(await store.rotate("newer-sign-in", session("newer-rotated"))).toBe(true);
    });
    await sweep;
    expect(await store.get("old-device-rotated")).toBeNull();
    expect(await store.get("older-sign-in")).not.toBeNull();
    expect(await store.get("newer-rotated")).not.toBeNull();
    expect(await store.get("newer-sign-in"), "its other tabs keep their grace").not.toBeNull();
  });

  it.each([false, true])(
    "rechecks wall clock after an unchanged row-lock wait (same hash: %s)",
    async (sameHash) => {
      const source = session("locked-expiry-source");
      const replacement = session(sameHash ? source.tokenHash : "locked-expiry-replacement");
      await store.create(source);
      expect(await store.get(source.tokenHash)).not.toBeNull();
      await sql`update web_sessions set expires_at = clock_timestamp() + interval '3 seconds'
      where token_hash = ${source.tokenHash}`;
      let rotation: Promise<boolean> | undefined;
      try {
        await sql.begin(async (tx) => {
          const [holder] = await tx`select pg_backend_pid() as pid`;
          await tx`select token_hash from web_sessions where token_hash = ${source.tokenHash} for update`;
          rotation = store.rotate(source.tokenHash, replacement);
          await waitForBlocked(holder!.pid);
          const [before] = await tx`select expires_at > clock_timestamp() as live from web_sessions
          where token_hash = ${source.tokenHash}`;
          expect(before!.live).toBe(true);
          await tx`select pg_sleep(greatest(0, extract(epoch from expires_at - clock_timestamp()))::float8 + 0.01)
          from web_sessions where token_hash = ${source.tokenHash}`;
          const [after] = await tx`select expires_at > now() as transaction_live,
          expires_at <= clock_timestamp() as expired from web_sessions where token_hash = ${source.tokenHash}`;
          expect(after).toMatchObject({ transaction_live: true, expired: true });
        });
        expect(await rotation).toBe(false);
        expect(await store.get(replacement.tokenHash)).toBeNull();
        const rows = await sql`select token_hash from web_sessions`;
        expect(rows).toEqual([{ token_hash: source.tokenHash }]);
      } finally {
        await rotation;
      }
    },
    10_000,
  );

  it("does not renew an expired session using an older transaction's now()", async () => {
    const source = session("old-transaction-source");
    await store.create(source);
    await sql.begin(async (tx) => {
      await tx`update web_sessions set expires_at = now() + interval '0.2 seconds'
        where token_hash = ${source.tokenHash}`;
      await tx`select pg_sleep(0.3)`;
      const [row] = await tx`select expires_at > now() as transaction_live,
        expires_at <= clock_timestamp() as expired from web_sessions where token_hash = ${source.tokenHash}`;
      expect(row).toMatchObject({ transaction_live: true, expired: true });
      const txStore = createPostgresSessionStore(tx as unknown as Sql);
      expect(await txStore.rotate(source.tokenHash, session("old-transaction-replacement"))).toBe(
        false,
      );
      expect(await txStore.rotate(source.tokenHash, source)).toBe(false);
    });
    expect(await store.get("old-transaction-replacement")).toBeNull();
  });

  it("rolls back deletion when replacement insertion fails", async () => {
    const source = session("rollback-source");
    await store.create(source);
    await sql`alter table web_sessions add constraint rotation_fixture_username
      check (username <> 'invalid-replacement')`;
    try {
      await expect(
        store.rotate(source.tokenHash, {
          ...session("rollback-replacement"),
          username: "invalid-replacement",
        }),
      ).rejects.toMatchObject({ code: "23514" });
      expect(await store.get(source.tokenHash)).toMatchObject({ username: source.username });
      expect(await store.get("rollback-replacement")).toBeNull();
      expect(await sql`select token_hash from web_sessions`).toEqual([
        { token_hash: source.tokenHash },
      ]);
    } finally {
      await sql`alter table web_sessions drop constraint rotation_fixture_username`;
    }
  });
});
