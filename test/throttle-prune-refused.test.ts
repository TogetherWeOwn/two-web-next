import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkJoinThrottle, THROTTLE_COUNTER_RETENTION_MINUTES } from "../src/join/service";
import type { Sql } from "../src/sessions";
import {
  createMemberDataFixture,
  testDatabaseUrl,
  type MemberDataFixture,
} from "./helpers/member-data-db";

describe("throttle-prune-refused test containment", () => {
  it("refuses staging/production URLs before a driver can connect", () => {
    for (const host of ["production.example.test", "staging.example.test"]) {
      expect(() => testDatabaseUrl(`postgres://agent_test@${host}/two_web_next`, {})).toThrow(
        "refusing before connecting",
      );
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "throttle prune on refused requests (agent-testdb)",
  () => {
    let fixture: MemberDataFixture;

    const MAX = 3;
    const EXPIRED_MINUTES = THROTTLE_COUNTER_RETENTION_MINUTES + 5;
    const MID_MINUTES = THROTTLE_COUNTER_RETENTION_MINUTES - 3;

    beforeAll(async () => {
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 4 });
    });
    beforeEach(async () => {
      await fixture.reset();
      await fixture.client`delete from web_throttle_hits`;
    });
    afterAll(async () => {
      await fixture?.dispose();
    });

    const sql = () => fixture.client as unknown as Sql;

    const seed = async (bucket: string, ageMinutes: number, count = 1) => {
      for (let i = 0; i < count; i++) {
        await fixture.client`insert into web_throttle_hits (bucket, at)
          values (${bucket}, clock_timestamp() - make_interval(mins => ${ageMinutes}))`;
      }
    };

    const rows = async () =>
      fixture.client<{ bucket: string; at_ms: number }[]>`
        select bucket, (extract(epoch from at) * 1000)::float8 as at_ms
        from web_throttle_hits order by bucket, at`;

    const countFor = async (bucket: string) =>
      (await rows()).filter((r) => r.bucket === bucket).length;

    const expiredRows = async () => {
      const floor = Date.now() - THROTTLE_COUNTER_RETENTION_MINUTES * 60_000;
      return (await rows()).filter((r) => r.at_ms <= floor);
    };

    const refuseBucket = async (bucket: string) => {
      await seed(bucket, 0, MAX);
      const verdict = await checkJoinThrottle(sql(), bucket, MAX);
      expect(verdict.limited).toBe(true);
      if (verdict.limited) expect(verdict.retryAfter).toBeGreaterThanOrEqual(1);
      return verdict;
    };

    it("a refused request drains expired rows from every bucket and records no new hit", async () => {
      const refused = "prune-refused-main";
      await seed(refused, EXPIRED_MINUTES, 2);
      await seed("prune-refused-stray", EXPIRED_MINUTES, 2);
      await seed("prune-refused-fresh", 0);
      await seed("prune-refused-mid", MID_MINUTES);
      expect(await expiredRows()).toHaveLength(4);

      await refuseBucket(refused);

      expect(await expiredRows()).toEqual([]);
      const seen = (await rows()).map((r) => r.bucket);
      expect(seen).toContain("prune-refused-fresh");
      expect(seen).toContain("prune-refused-mid");
      expect(seen).not.toContain("prune-refused-stray");
      expect(await countFor(refused)).toBe(MAX);
    });

    it("sustained refused load drains accumulation instead of letting expired rows pile up", async () => {
      const refused = "prune-refused-sustained";
      await seed(refused, 0, MAX);
      for (let i = 0; i < 5; i++) await seed(`prune-refused-pile-${i}`, EXPIRED_MINUTES, 2);
      expect(await expiredRows()).toHaveLength(10);

      for (let i = 0; i < 3; i++) {
        const verdict = await checkJoinThrottle(sql(), refused, MAX);
        expect(verdict.limited).toBe(true);
      }

      expect(await expiredRows()).toEqual([]);
      expect(await countFor(refused)).toBe(MAX);
      expect(await rows()).toHaveLength(MAX);
    });

    it("pruning on a refused request frees no capacity: the next request is still refused", async () => {
      const refused = "prune-refused-boundary-full";
      await seed(refused, EXPIRED_MINUTES, 2);
      await refuseBucket(refused);

      const again = await checkJoinThrottle(sql(), refused, MAX);
      expect(again.limited).toBe(true);
      expect(await expiredRows()).toEqual([]);
      expect(await countFor(refused)).toBe(MAX);
    });

    it("a bucket one below budget is admitted when only expired or out-of-window rows would fill it", async () => {
      const bucket = "prune-refused-boundary-open";
      await seed(bucket, 0, MAX - 1);
      await seed(bucket, EXPIRED_MINUTES, 3);
      await seed(bucket, MID_MINUTES);

      const verdict = await checkJoinThrottle(sql(), bucket, MAX);

      expect(verdict).toEqual({ limited: false });
      expect(await expiredRows()).toEqual([]);
      expect(await countFor(bucket)).toBe(MAX + 1);
      const next = await checkJoinThrottle(sql(), bucket, MAX);
      expect(next.limited).toBe(true);
      expect(await countFor(bucket)).toBe(MAX + 1);
    });
  },
);
