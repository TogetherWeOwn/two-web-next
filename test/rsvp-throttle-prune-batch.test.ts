import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newEventKey } from "../src/admin/validation";
import { events, rsvps } from "../src/db/admin-schema";
import { withdrawRsvp, writeRsvp } from "../src/events/rsvp";
import { eq } from "drizzle-orm";
import {
  createMemberDataFixture,
  testDatabaseUrl,
  type MemberDataFixture,
} from "./helpers/member-data-db";

const BATCH = 1000;
const NO_WAIT_MS = 15_000;

describe("rsvp throttle prune batch test containment", () => {
  it("refuses a non-test DATABASE_URL before driver construction", () => {
    expect(() => testDatabaseUrl("postgres://agent_test@staging.example.test/some_db", {})).toThrow(
      "refusing before connecting",
    );
  });
});

describe.skipIf(!process.env.DATABASE_URL)("rsvp throttle prune batch (agent-testdb)", () => {
  let fixture: MemberDataFixture;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 6 });
  });
  beforeEach(async () => {
    await fixture.reset();
    await fixture.client`delete from web_throttle_hits`;
  });
  afterAll(async () => {
    await fixture?.dispose();
  });

  const seedEvent = async (over: Partial<typeof events.$inferInsert> = {}) => {
    const [row] = await fixture.db
      .insert(events)
      .values({
        eventKey: newEventKey(),
        title: "Batch prune night",
        startsAt: new Date("2099-01-01T20:00:00Z"),
        endsAt: new Date("2099-01-01T22:00:00Z"),
        status: "published",
        ...over,
      })
      .returning();
    return row!;
  };

  const seedExpired = async (bucket: string, n: number) => {
    await fixture.client`insert into web_throttle_hits (bucket, at)
      select ${bucket}, clock_timestamp() - interval '10 minutes'
      from generate_series(1, ${n})`;
  };
  const seedFresh = async (bucket: string, n: number) => {
    await fixture.client`insert into web_throttle_hits (bucket, at)
      select ${bucket}, clock_timestamp() from generate_series(1, ${n})`;
  };
  const countBucket = async (bucket: string): Promise<number> => {
    const [r] =
      (await fixture.client`select count(*)::int as n from web_throttle_hits where bucket = ${bucket}`) as unknown as [
        { n: number },
      ];
    return r!.n;
  };

  const holdBucketRows = (bucket: string) => {
    let release!: () => void;
    let signalAcquired!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const acquired = new Promise<void>((r) => (signalAcquired = r));
    const holder = fixture.client.begin(async (tx) => {
      await tx`select id from web_throttle_hits where bucket = ${bucket} for update`;
      signalAcquired();
      await held;
    });
    return { acquired, release, holder };
  };

  const within = async <T>(pending: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not complete within ${ms}ms`)), ms);
    });
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  it("one write deletes at most one bounded batch of expired rows and keeps every fresh row", async () => {
    const ev = await seedEvent();
    await seedExpired("batch-expired", BATCH + 1);
    await seedFresh("batch-fresh", 3);

    const first = await writeRsvp(fixture.db, ev.eventKey, "batch-drain-0", "maybe");
    expect(first.ok).toBe(true);
    const afterFirst = await countBucket("batch-expired");
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    expect(afterFirst).toBeLessThanOrEqual(BATCH + 1);
    expect(BATCH + 1 - afterFirst).toBeGreaterThan(0);
    expect(BATCH + 1 - afterFirst).toBeLessThanOrEqual(BATCH);
    expect(await countBucket("batch-fresh")).toBe(3);

    for (let i = 1; i <= 20 && (await countBucket("batch-expired")) > 0; i++) {
      const next = await writeRsvp(fixture.db, ev.eventKey, `batch-drain-${i}`, "maybe");
      expect(next.ok).toBe(true);
    }
    expect(await countBucket("batch-expired")).toBe(0);
    expect(await countBucket("batch-fresh")).toBe(3);
  });

  it("a PUT completes without waiting for an unrelated locked expired row, and a later write drains it", async () => {
    const ev = await seedEvent();
    await seedExpired("unrelated-locked-put", 2);
    await seedFresh("bystander-fresh-put", 1);
    const lock = holdBucketRows("unrelated-locked-put");
    await lock.acquired;

    const pending = writeRsvp(fixture.db, ev.eventKey, "independent-put", "maybe");
    try {
      const result = await within(
        pending,
        NO_WAIT_MS,
        "independent PUT while an unrelated expired-row lock was held",
      );
      expect(result.ok).toBe(true);
      expect(await countBucket("unrelated-locked-put")).toBe(2);
      expect(await countBucket("bystander-fresh-put")).toBe(1);
      expect(await countBucket("rsvp-write:independent-put")).toBe(1);
    } finally {
      lock.release();
      await lock.holder;
      await pending.catch(() => undefined);
    }

    const later = await writeRsvp(fixture.db, ev.eventKey, "later-put", "maybe");
    expect(later.ok).toBe(true);
    expect(await countBucket("unrelated-locked-put")).toBe(0);
    expect(await countBucket("bystander-fresh-put")).toBe(1);
  }, 60_000);

  it("a DELETE completes without waiting for an unrelated locked expired row", async () => {
    const ev = await seedEvent();
    const member = "independent-delete";
    const put = await writeRsvp(fixture.db, ev.eventKey, member, "maybe");
    expect(put.ok).toBe(true);

    await seedExpired("unrelated-locked-delete", 2);
    const lock = holdBucketRows("unrelated-locked-delete");
    await lock.acquired;

    const pending = withdrawRsvp(fixture.db, ev.eventKey, member);
    try {
      const result = await within(
        pending,
        NO_WAIT_MS,
        "independent DELETE while an unrelated expired-row lock was held",
      );
      expect(result).toMatchObject({ limited: false, deleted: true });
      expect(await countBucket("unrelated-locked-delete")).toBe(2);
      const remaining = await fixture.db.select().from(rsvps).where(eq(rsvps.eventId, ev.id));
      expect(remaining).toHaveLength(0);
      expect(await countBucket(`rsvp-write:${member}`)).toBe(2);
    } finally {
      lock.release();
      await lock.holder;
      await pending.catch(() => undefined);
    }
  }, 60_000);

  it("control: expiry is still judged after the lock wait and a refused write spends nothing", async () => {
    const ev = await seedEvent();
    const member = "expiry-control";
    const put = await writeRsvp(fixture.db, ev.eventKey, member, "going");
    expect(put.ok).toBe(true);
    await fixture.client`delete from web_throttle_hits where bucket = ${`rsvp-write:${member}`}`;
    await fixture.client`update events set ends_at = clock_timestamp() + interval '3 seconds' where id = ${ev.id}`;

    let release!: () => void;
    let signalAcquired!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const acquired = new Promise<void>((r) => (signalAcquired = r));
    const holder = fixture.client.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${"rsvp-write:" + member}))`;
      signalAcquired();
      await held;
    });
    await acquired;

    const pending = writeRsvp(fixture.db, ev.eventKey, member, "maybe");
    try {
      await fixture.client`select pg_sleep(greatest(0, extract(epoch from (ends_at - clock_timestamp())) + 0.2)) from events where id = ${ev.id}`;
    } finally {
      release();
      await holder;
    }
    const result = await pending;
    expect(result).toEqual({ ok: false, reason: "closed", why: "past" });
    const [row] = await fixture.db.select().from(rsvps).where(eq(rsvps.eventId, ev.id));
    expect(row!.status).toBe("going");
    expect(await countBucket(`rsvp-write:${member}`)).toBe(0);
  }, 30_000);
});
