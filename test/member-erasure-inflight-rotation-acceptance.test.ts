import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  countMemberRows,
  eraseMember,
  type ErasureCounts,
  type ErasureResult,
} from "../src/member-erasure";
import { createPostgresSessionStore, migrate, type Sql } from "../src/sessions";
import { createJobsFixture, type JobsFixture } from "./helpers/jobs-db";

const url = process.env.DATABASE_URL;
const VICTIM = "100000000000000401";
const BYSTANDER = "100000000000000402";
const DATED = "2025-06-01T12:00:00.000Z";
const EVENT_KEY = "01J000000000000000000000E4";

const session = (tokenHash: string, userId = VICTIM) => ({
  tokenHash,
  userId,
  username: "erasure-inflight-fixture",
  avatar: null,
  member: true,
  moderator: false,
  expiresAt: new Date(Date.now() + 3600_000),
});

const ZERO: ErasureCounts = {
  users: 0,
  profiles: 0,
  rsvps: 0,
  web_sessions: 0,
  web_session_grace: 0,
  join_attempts: 0,
  event_echo_members: 0,
  account_retention: 0,
};

describe.skipIf(!url)("member erasure against already-in-flight rotations", () => {
  let fixture: JobsFixture;
  let store: ReturnType<typeof createPostgresSessionStore>;
  let eventId: number;

  beforeAll(async () => {
    fixture = await createJobsFixture(url!, { max: 16 });
    await migrate(fixture.client as unknown as Sql);
    store = createPostgresSessionStore(fixture.client as unknown as Sql);
  });

  beforeEach(async () => {
    await fixture.client`delete from web_session_grace`;
    await fixture.client`delete from web_sessions`;
    await fixture.client`delete from account_retention`;
    await fixture.client`delete from rsvps`;
    await fixture.client`delete from profiles`;
    await fixture.client`delete from join_attempts`;
    await fixture.client`delete from events`;
    await fixture.client`delete from users`;
    const [event] = (await fixture.client`insert into events
      (event_key, title, starts_at, ends_at) values
      (${EVENT_KEY}, 'Synthetic erasure race event', '2099-11-04T20:00:00Z', '2099-11-04T22:00:00Z')
      returning id`) as { id: number }[];
    eventId = event!.id;
  });

  // Sign-in must not move or add a date, whichever statement wins a race.
  afterEach(async () => {
    expect(
      await fixture.client`select user_id from account_retention where protected_at <> ${DATED}`,
    ).toHaveLength(0);
  });

  afterAll(async () => fixture?.dispose());

  const date = (id: string) =>
    fixture.client`insert into account_retention (user_id, protected_at) values (${id}, ${DATED})`;

  const sql = () => fixture.client as unknown as Parameters<typeof eraseMember>[0];

  const seedMember = async (id: string, username: string) => {
    await fixture.client`insert into users (id, username, member) values (${id}, ${username}, true)`;
    await fixture.client`insert into profiles (user_id, bio, games, timezone)
      values (${id}, ${`bio for ${id}`}, '["Synthetic Game"]', 'Europe/London')`;
    await fixture.client`insert into rsvps (event_id, user_id, status)
      values (${eventId}, ${id}, 'going')`;
    await fixture.client`insert into join_attempts (outcome, source, request_id, discord_id)
      values ('added', 'site', ${`request-${id}`}, ${id})`;
    await date(id);
  };

  const sessionRows = async (userId: string) => {
    const [row] = await fixture.client<{ n: number }[]>`select count(*)::int as n
      from web_sessions where user_id = ${userId}`;
    return row?.n ?? 0;
  };

  function holdRow(tokenHash: string) {
    let release!: () => void;
    let signalLocked!: (pid: number) => void;
    let failLocked!: (error: unknown) => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locked = new Promise<number>((resolve, reject) => {
      signalLocked = resolve;
      failLocked = reject;
    });
    const done = (async () => {
      try {
        await fixture.client.begin(async (tx) => {
          const [holder] = await tx`select pg_backend_pid() as pid`;
          await tx`select token_hash from web_sessions where token_hash = ${tokenHash} for update`;
          signalLocked(holder!.pid);
          await gate;
        });
      } catch (error) {
        failLocked(error);
        throw error;
      }
    })();
    return { locked, release, done };
  }

  async function lockWaiters(holderPids: number[]) {
    const rows = await fixture.client<{ pid: number; blockers: number[] }[]>`
      select pid, pg_blocking_pids(pid) as blockers from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    const waiting = new Set<number>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of rows) {
        if (waiting.has(row.pid)) continue;
        if (row.blockers.some((pid) => holderPids.includes(pid) || waiting.has(pid))) {
          waiting.add(row.pid);
          grew = true;
        }
      }
    }
    return waiting.size;
  }

  async function waitForLockWaiters(holderPids: number[], atLeast: number) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await lockWaiters(holderPids)) >= atLeast) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`fewer than ${atLeast} contender(s) reached the held row locks`);
  }

  it.each(["erasure", "replacement"])(
    "erases the date and writes no new one when %s locks first",
    async (first) => {
      await seedMember(VICTIM, "synthetic-erase-race-a");
      await store.create(session("source"));
      await store.create(session("other", BYSTANDER));
      await date(BYSTANDER);
      const hold = holdRow("source");
      const replace = () => store.replace("source", session("replacement"));
      const erase = () => eraseMember(sql(), VICTIM, { dryRun: false });
      const holder = await hold.locked;
      const pending = [];
      try {
        pending.push(first === "erasure" ? erase() : replace());
        await waitForLockWaiters([holder], 1);
        pending.push(first === "erasure" ? replace() : erase());
        await waitForLockWaiters([holder], 2);
      } finally {
        hold.release();
        await Promise.all([hold.done, ...pending]);
      }
      const survives = first === "erasure";
      expect(await countMemberRows(sql(), VICTIM)).toEqual({
        ...ZERO,
        web_sessions: survives ? 1 : 0,
      });
      expect(await store.get("source")).toBeNull();
      expect(Boolean(await store.get("replacement"))).toBe(survives);
      expect(await countMemberRows(sql(), BYSTANDER)).toEqual({
        ...ZERO,
        web_sessions: 1,
        account_retention: 1,
      });
    },
  );

  it("removes the successor of a rotation already in flight at the session deletion", async () => {
    await seedMember(VICTIM, "synthetic-erase-race-a");
    await seedMember(BYSTANDER, "synthetic-erase-race-b");
    await store.create(session("race-source"));
    await store.create(session("race-plain"));
    await store.create(session("race-bystander", BYSTANDER));
    const stableStatus = await store.statusHash("race-source");
    expect(stableStatus).not.toBeNull();
    expect(await store.isActive(stableStatus!)).toBe(true);

    const sourceHold = holdRow("race-source");
    const plainHold = holdRow("race-plain");
    let rotation: Promise<boolean> | undefined;
    let erasure: Promise<ErasureResult> | undefined;
    let erasureSettled = false;
    try {
      const holderPids = [await sourceHold.locked, await plainHold.locked];
      rotation = store.rotate("race-source", session("race-successor"));
      await waitForLockWaiters(holderPids, 1);
      erasure = eraseMember(sql(), VICTIM, { dryRun: false }).then(
        (counts) => {
          erasureSettled = true;
          return counts;
        },
        (error: unknown) => {
          erasureSettled = true;
          throw error;
        },
      );
      await waitForLockWaiters(holderPids, 2);

      sourceHold.release();
      await sourceHold.done;
      expect(await rotation).toBe(true);
      expect(erasureSettled).toBe(false);
      expect(await store.get("race-successor")).not.toBeNull();

      plainHold.release();
      await plainHold.done;

      const raced = await erasure!;
      expect(raced).toMatchObject({
        users: 1,
        profiles: 1,
        rsvps: 1,
        web_sessions: 2,
        web_session_grace: 1,
        join_attempts: 1,
        event_echo_members: 0,
        account_retention: 1,
      });
      expect(raced.passes).toBe(raced.deletesPerPass.length);
      expect(raced.deletesPerPass.reduce((total, deleted) => total + deleted, 0)).toBe(
        raced.web_sessions,
      );
      expect(await sessionRows(VICTIM)).toBe(0);
      expect(await store.get("race-source")).toBeNull();
      expect(await store.get("race-successor")).toBeNull();
      expect(await store.get("race-plain")).toBeNull();
      expect(await store.isActive(stableStatus!)).toBe(false);
      expect(await store.rotate("race-successor", session("race-revival"))).toBe(false);
      expect(await store.get("race-revival")).toBeNull();
      await expect(eraseMember(sql(), VICTIM, { dryRun: false })).resolves.toEqual({
        ...ZERO,
        passes: 1,
        deletesPerPass: [0],
      });
      expect(await countMemberRows(sql(), BYSTANDER)).toEqual({
        users: 1,
        profiles: 1,
        rsvps: 1,
        web_sessions: 1,
        web_session_grace: 0,
        join_attempts: 1,
        event_echo_members: 0,
        account_retention: 1,
      });
      expect(await store.get("race-bystander")).not.toBeNull();
    } finally {
      sourceHold.release();
      plainHold.release();
      await Promise.allSettled(
        [sourceHold.done, plainHold.done, rotation, erasure].filter(Boolean),
      );
    }
  }, 15_000);

  it("converges over multiple in-flight source rotations and isolates another member", async () => {
    await seedMember(VICTIM, "synthetic-erase-multi-a");
    await seedMember(BYSTANDER, "synthetic-erase-multi-b");
    const sources = ["multi-source-1", "multi-source-2", "multi-source-3"];
    const successors = sources.map((source) => source.replace("source", "successor"));
    for (const source of sources) await store.create(session(source));
    await store.create(session("multi-plain"));
    await store.create(session("multi-bystander-source", BYSTANDER));
    const stableStatuses: string[] = [];
    for (const source of sources) {
      const status = await store.statusHash(source);
      expect(status).not.toBeNull();
      stableStatuses.push(status!);
    }

    const sourceHolds = sources.map((source) => holdRow(source));
    const plainHold = holdRow("multi-plain");
    const rotations: Promise<boolean>[] = [];
    let erasure: Promise<ErasureResult> | undefined;
    let erasureSettled = false;
    try {
      const holderPids = [
        ...(await Promise.all(sourceHolds.map((h) => h.locked))),
        await plainHold.locked,
      ];
      for (const [i, source] of sources.entries())
        rotations.push(store.rotate(source, session(successors[i]!)));
      await waitForLockWaiters(holderPids, sources.length);
      erasure = eraseMember(sql(), VICTIM, { dryRun: false }).then(
        (counts) => {
          erasureSettled = true;
          return counts;
        },
        (error: unknown) => {
          erasureSettled = true;
          throw error;
        },
      );
      await waitForLockWaiters(holderPids, sources.length + 1);

      for (const [i, hold] of sourceHolds.entries()) {
        hold.release();
        await hold.done;
        expect(await rotations[i]).toBe(true);
      }
      expect(erasureSettled).toBe(false);
      for (const successor of successors) expect(await store.get(successor)).not.toBeNull();
      expect(
        await store.rotate(
          "multi-bystander-source",
          session("multi-bystander-successor", BYSTANDER),
        ),
      ).toBe(true);

      plainHold.release();
      await plainHold.done;

      const multi = await erasure!;
      expect(multi).toMatchObject({
        users: 1,
        profiles: 1,
        rsvps: 1,
        web_sessions: 4,
        web_session_grace: 3,
        join_attempts: 1,
        event_echo_members: 0,
        account_retention: 1,
      });
      expect(multi.passes).toBe(multi.deletesPerPass.length);
      expect(multi.deletesPerPass.reduce((total, deleted) => total + deleted, 0)).toBe(
        multi.web_sessions,
      );
      expect(await sessionRows(VICTIM)).toBe(0);
      for (const token of [...sources, ...successors, "multi-plain"])
        expect(await store.get(token), token).toBeNull();
      for (const status of stableStatuses) expect(await store.isActive(status)).toBe(false);
      for (const successor of successors)
        expect(await store.rotate(successor, session(`${successor}-revival`))).toBe(false);
      expect(await countMemberRows(sql(), BYSTANDER)).toEqual({
        users: 1,
        profiles: 1,
        rsvps: 1,
        web_sessions: 1,
        web_session_grace: 1,
        join_attempts: 1,
        event_echo_members: 0,
        account_retention: 1,
      });
      expect(await store.get("multi-bystander-source")).toMatchObject({ userId: BYSTANDER });
      expect(await store.get("multi-bystander-successor")).toMatchObject({ userId: BYSTANDER });
    } finally {
      for (const hold of sourceHolds) hold.release();
      plainHold.release();
      await Promise.allSettled(
        [...sourceHolds.map((h) => h.done), plainHold.done, ...rotations, erasure].filter(Boolean),
      );
    }
  }, 15_000);

  it("lets an erasure queued ahead of rotation win without minting a successor (control)", async () => {
    await seedMember(VICTIM, "synthetic-erase-ahead-a");
    await store.create(session("ahead-source"));

    const hold = holdRow("ahead-source");
    let rotation: Promise<boolean> | undefined;
    let erasure: Promise<ErasureResult> | undefined;
    try {
      const holderPids = [await hold.locked];
      erasure = eraseMember(sql(), VICTIM, { dryRun: false });
      await waitForLockWaiters(holderPids, 1);
      rotation = store.rotate("ahead-source", session("ahead-successor"));
      await waitForLockWaiters(holderPids, 2);

      hold.release();
      await hold.done;

      const won = await erasure!;
      expect(won).toMatchObject({
        users: 1,
        profiles: 1,
        rsvps: 1,
        web_sessions: 1,
        web_session_grace: 0,
        join_attempts: 1,
        event_echo_members: 0,
        account_retention: 1,
      });
      expect(won.passes).toBe(won.deletesPerPass.length);
      expect(won.deletesPerPass.reduce((total, deleted) => total + deleted, 0)).toBe(
        won.web_sessions,
      );
      expect(await rotation).toBe(false);
      expect(await store.get("ahead-successor")).toBeNull();
      expect(await sessionRows(VICTIM)).toBe(0);
    } finally {
      hold.release();
      await Promise.allSettled([hold.done, rotation, erasure].filter(Boolean));
    }
  }, 15_000);

  it("keeps dry-run read-only around rotation and erases a settled successor (controls)", async () => {
    await seedMember(VICTIM, "synthetic-erase-dry-a");
    await store.create(session("dry-source"));
    await store.create(session("dry-plain"));

    await expect(eraseMember(sql(), VICTIM, { dryRun: true })).resolves.toEqual({
      users: 1,
      profiles: 1,
      rsvps: 1,
      web_sessions: 2,
      web_session_grace: 0,
      join_attempts: 1,
      event_echo_members: 0,
      account_retention: 1,
      passes: 0,
      deletesPerPass: [],
    });
    expect(await store.rotate("dry-source", session("dry-successor"))).toBe(true);
    expect(await store.get("dry-source")).toMatchObject({ userId: VICTIM });
    expect(await store.get("dry-successor")).toMatchObject({ userId: VICTIM });
    await expect(eraseMember(sql(), VICTIM, { dryRun: true })).resolves.toEqual({
      users: 1,
      profiles: 1,
      rsvps: 1,
      web_sessions: 2,
      web_session_grace: 1,
      join_attempts: 1,
      event_echo_members: 0,
      account_retention: 1,
      passes: 0,
      deletesPerPass: [],
    });
    expect(await store.get("dry-source")).toMatchObject({ userId: VICTIM });
    expect(await sessionRows(VICTIM)).toBe(2);

    await expect(eraseMember(sql(), VICTIM, { dryRun: false })).resolves.toEqual({
      users: 1,
      profiles: 1,
      rsvps: 1,
      web_sessions: 2,
      web_session_grace: 1,
      join_attempts: 1,
      event_echo_members: 0,
      account_retention: 1,
      passes: 1,
      deletesPerPass: [2],
    });
    expect(await sessionRows(VICTIM)).toBe(0);
    expect(await store.get("dry-source")).toBeNull();
    expect(await store.get("dry-successor")).toBeNull();
    await expect(eraseMember(sql(), VICTIM, { dryRun: false })).resolves.toEqual({
      ...ZERO,
      passes: 1,
      deletesPerPass: [0],
    });

    await store.create(session("dry-new-signin"));
    expect(await store.get("dry-new-signin")).toMatchObject({ userId: VICTIM });
  });

  it("rolls back all deletions when a late deletion fails (control)", async () => {
    await seedMember(VICTIM, "synthetic-erase-rollback-a");
    await seedMember(BYSTANDER, "synthetic-erase-rollback-b");
    await store.create(session("rollback-source"));
    await store.create(session("rollback-bystander", BYSTANDER));
    expect(await store.rotate("rollback-source", session("rollback-successor"))).toBe(true);
    const before = await countMemberRows(sql(), VICTIM);
    expect(before).toEqual({
      users: 1,
      profiles: 1,
      rsvps: 1,
      web_sessions: 1,
      web_session_grace: 1,
      join_attempts: 1,
      event_echo_members: 0,
      account_retention: 1,
    });

    await fixture.client.unsafe(
      `create function erasure_rollback_guard() returns trigger language plpgsql as 'begin raise exception ''synthetic erasure failure''; end'`,
    );
    await fixture.client.unsafe(
      `create trigger erasure_rollback_guard before delete on join_attempts for each row execute function erasure_rollback_guard()`,
    );
    try {
      await expect(eraseMember(sql(), VICTIM, { dryRun: false })).rejects.toThrow(
        "synthetic erasure failure",
      );
      expect(await countMemberRows(sql(), VICTIM)).toEqual(before);
      expect(await store.get("rollback-source")).toMatchObject({ userId: VICTIM });
      expect(await store.get("rollback-successor")).toMatchObject({ userId: VICTIM });
    } finally {
      await fixture.client.unsafe(`drop trigger if exists erasure_rollback_guard on join_attempts`);
      await fixture.client.unsafe(`drop function if exists erasure_rollback_guard()`);
    }
    await expect(eraseMember(sql(), VICTIM, { dryRun: false })).resolves.toEqual({
      ...before,
      passes: 1,
      deletesPerPass: [1],
    });
    expect(await countMemberRows(sql(), VICTIM)).toEqual(ZERO);
    expect(await store.get("rollback-source")).toBeNull();
    expect(await store.get("rollback-successor")).toBeNull();
    expect(await countMemberRows(sql(), BYSTANDER)).toEqual({
      users: 1,
      profiles: 1,
      rsvps: 1,
      web_sessions: 1,
      web_session_grace: 0,
      join_attempts: 1,
      event_echo_members: 0,
      account_retention: 1,
    });
  }, 15_000);
});
