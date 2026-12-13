import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkJoinThrottle, THROTTLE_COUNTER_RETENTION_MINUTES } from "../src/join/service";
import type { Sql } from "../src/sessions";
import {
  createMemberDataFixture,
  testDatabaseUrl,
  type MemberDataFixture,
} from "./helpers/member-data-db";

const BATCH = 1000;
const BACKLOG = 5000;
const MAX = 3;
const EXPIRED_MINUTES = THROTTLE_COUNTER_RETENTION_MINUTES + 5;

describe("join-throttle-prune-batch test containment", () => {
  it("refuses staging/production URLs before a driver can connect", () => {
    for (const host of ["production.example.test", "staging.example.test"]) {
      expect(() => testDatabaseUrl(`postgres://agent_test@${host}/two_web_next`, {})).toThrow(
        "refusing before connecting",
      );
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)("join throttle prune batch (agent-testdb)", () => {
  let fixture: MemberDataFixture;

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

  const seedExpired = async (bucket: string, n: number) => {
    await fixture.client`insert into web_throttle_hits (bucket, at)
      select ${bucket}, clock_timestamp() - make_interval(mins => ${EXPIRED_MINUTES})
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

  it("one refused request deletes at most one bounded batch of a 5k expired backlog", async () => {
    const refused = "join-batch-refused";
    await seedExpired("join-batch-backlog", BACKLOG);
    await seedFresh("join-batch-bystander", 2);
    await seedFresh(refused, MAX);

    const verdict = await checkJoinThrottle(sql(), refused, MAX);

    expect(verdict.limited).toBe(true);
    if (verdict.limited) expect(verdict.retryAfter).toBeGreaterThanOrEqual(1);
    expect(await countBucket(refused)).toBe(MAX);
    expect(await countBucket("join-batch-bystander")).toBe(2);
    const afterFirst = await countBucket("join-batch-backlog");
    expect(BACKLOG - afterFirst).toBeGreaterThan(0);
    expect(BACKLOG - afterFirst).toBeLessThanOrEqual(BATCH);

    const again = await checkJoinThrottle(sql(), refused, MAX);
    expect(again.limited).toBe(true);
    expect(await countBucket(refused)).toBe(MAX);
    const afterSecond = await countBucket("join-batch-backlog");
    expect(afterFirst - afterSecond).toBeGreaterThan(0);
    expect(afterFirst - afterSecond).toBeLessThanOrEqual(BATCH);
  });

  it("one admitted request deletes at most one bounded batch of a 5k expired backlog", async () => {
    const bucket = "join-batch-admitted";
    await seedExpired("join-batch-backlog", BACKLOG);
    await seedFresh("join-batch-bystander", 2);

    const verdict = await checkJoinThrottle(sql(), bucket, MAX);

    expect(verdict).toEqual({ limited: false });
    expect(await countBucket(bucket)).toBe(1);
    expect(await countBucket("join-batch-bystander")).toBe(2);
    const afterFirst = await countBucket("join-batch-backlog");
    expect(BACKLOG - afterFirst).toBeGreaterThan(0);
    expect(BACKLOG - afterFirst).toBeLessThanOrEqual(BATCH);

    const again = await checkJoinThrottle(sql(), bucket, MAX);
    expect(again).toEqual({ limited: false });
    expect(await countBucket(bucket)).toBe(2);
    const afterSecond = await countBucket("join-batch-backlog");
    expect(afterFirst - afterSecond).toBeGreaterThan(0);
    expect(afterFirst - afterSecond).toBeLessThanOrEqual(BATCH);
  });

  it("control: a refused request drains a below-batch backlog completely and stays refused", async () => {
    const refused = "join-batch-control-refused";
    await seedExpired("join-batch-backlog-small", 40);
    await seedFresh(refused, MAX);

    const verdict = await checkJoinThrottle(sql(), refused, MAX);

    expect(verdict.limited).toBe(true);
    expect(await countBucket("join-batch-backlog-small")).toBe(0);
    expect(await countBucket(refused)).toBe(MAX);
  });

  it("control: a bucket one below budget admits and drains a below-batch backlog completely", async () => {
    const bucket = "join-batch-control-admitted";
    await seedExpired("join-batch-backlog-small", 40);
    await seedFresh(bucket, MAX - 1);

    const verdict = await checkJoinThrottle(sql(), bucket, MAX);

    expect(verdict).toEqual({ limited: false });
    expect(await countBucket("join-batch-backlog-small")).toBe(0);
    expect(await countBucket(bucket)).toBe(MAX);
    const next = await checkJoinThrottle(sql(), bucket, MAX);
    expect(next.limited).toBe(true);
    expect(await countBucket(bucket)).toBe(MAX);
  });
});
