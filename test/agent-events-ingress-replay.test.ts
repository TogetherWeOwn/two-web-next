// route-inventory: (none; service-level)
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Answer, digest, handleAgentEvent } from "../src/agent-events/service";
import {
  agentCfg,
  BASE_FIELDS,
  CALLER,
  expectSecretFree,
  liveGrant,
  noFetch,
  observeFakeDb,
  type ObserveOpts,
} from "./helpers/agent-events-harness";
import { type FakeGrant, makeFakeAgentDb } from "./helpers/fake-agent-ingress-db";

const CRED = "cred-replay-kill-001";
const GRANT_ID = "grant-replay-1";
const EVENT_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAA";
const cfg = agentCfg({ callerAgentId: CALLER, lockWaitMs: 50 });
const GRANT = liveGrant({ id: GRANT_ID, agent_id: CALLER });
let seq = 0;
const key = () => `replay-key-${++seq}`;
const innerHits = (f: ReturnType<typeof makeFakeAgentDb>) =>
  f.hits.filter((h) => h.bucket === `mutating:${GRANT_ID}` || h.bucket === "service-mutating")
    .length;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function seedSetup(
  opts: {
    grant?: Partial<FakeGrant>;
    storedBody?: string;
    prespend?: boolean;
    obs?: ObserveOpts;
  } = {},
) {
  noFetch();
  const fake = makeFakeAgentDb();
  await fake.addGrant(CRED, liveGrant({ ...GRANT, ...opts.grant }));
  if (opts.prespend) {
    fake.prespend(`mutating:${GRANT_ID}`);
    fake.prespend("service-mutating");
  }
  const body = { op: "create", idempotency_key: key(), fields: BASE_FIELDS };
  const stored = { event_key: EVENT_KEY, status: "draft" };
  fake.seedReplay(GRANT_ID, body.idempotency_key, {
    payload_digest: await digest(body),
    status: 201,
    body: opts.storedBody ?? JSON.stringify(stored),
    event_key: EVENT_KEY,
  });
  const obs = observeFakeDb(fake, opts.obs);
  const effects = {
    writeBack: vi.fn(async () => {}),
    readEvent: vi.fn(async () => ({ ok: false as const, code: "fixture" })),
  };
  const run = (b: unknown = body) => handleAgentEvent(obs.sql, cfg, b, CRED, null, effects);
  return { fake, obs, body, stored, effects, run };
}

async function expectDenied(
  ans: Answer,
  s: Awaited<ReturnType<typeof seedSetup>>,
  status: number,
  reason: string,
  reqBody: unknown = s.body,
  result = "denied",
  grantId: string | null = GRANT_ID,
) {
  expect([ans.status, ans.body.reason]).toEqual([status, reason]);
  expect(ans.body).not.toHaveProperty("replayed");
  expect(typeof ans.body.request_id).toBe("string");
  expect((ans.body.request_id as string).length).toBeGreaterThan(0);
  expect(s.fake.audits).toEqual([
    { grantId, operation: "create", result, reason, requestId: ans.body.request_id },
  ]);
  expect(s.obs.auditRows).toEqual([
    {
      grant_id: grantId,
      operation: "create",
      event_key: EVENT_KEY,
      idempotency_key: s.body.idempotency_key,
      payload_digest: await digest(reqBody),
      request_id: ans.body.request_id,
      result,
      reason_code: reason,
    },
  ]);
  expect([s.effects.writeBack.mock.calls.length, s.effects.readEvent.mock.calls.length]).toEqual([
    0, 0,
  ]);
  await expectSecretFree(ans, s.obs.auditRows, CRED);
}

describe("agent-events ingress replay (DB-free kill)", () => {
  it("replays stored/raced receipts free of inner budget, throttles fresh creates, and creates without replay flag", async () => {
    const s = await seedSetup({ prespend: true });
    const hits0 = innerHits(s.fake);
    const rep = await handleAgentEvent(s.fake.sql, cfg, s.body, CRED);
    expect([rep.status, rep.body.replayed, innerHits(s.fake)]).toEqual([201, true, hits0]);

    noFetch();
    const fSpent = makeFakeAgentDb();
    await fSpent.addGrant(CRED, GRANT);
    fSpent.prespend(`mutating:${GRANT_ID}`);
    fSpent.prespend("service-mutating");
    expect(
      (
        await handleAgentEvent(
          fSpent.sql,
          cfg,
          { op: "create", idempotency_key: key(), fields: BASE_FIELDS },
          CRED,
        )
      ).body.reason,
    ).toBe("rate_limited");

    const fRace = makeFakeAgentDb();
    await fRace.addGrant(CRED, GRANT);
    const raceBody = { op: "create", idempotency_key: key(), fields: BASE_FIELDS };
    fRace.armRace(GRANT_ID, raceBody.idempotency_key, {
      payload_digest: await digest(raceBody),
      status: 201,
      body: JSON.stringify({ event_key: "BBBBBBBBBBBBBBBBBBBBBBBBBB", status: "draft" }),
      event_key: "BBBBBBBBBBBBBBBBBBBBBBBBBB",
    });
    expect((await handleAgentEvent(fRace.sql, cfg, raceBody, CRED)).body.replayed).toBe(true);

    const fFresh = makeFakeAgentDb();
    await fFresh.addGrant(CRED, GRANT);
    const fresh = await handleAgentEvent(
      fFresh.sql,
      cfg,
      { op: "create", idempotency_key: key(), fields: BASE_FIELDS },
      CRED,
    );
    expect(fresh.status).toBe(201);
    expect(fresh.body).not.toHaveProperty("replayed");
  });
});

describe("fast-replay grant revalidation and precedence", () => {
  it("revalidates disable, removal, clock expiry, and grant-lock contention after idempotency wait", async () => {
    const dis = await seedSetup({ prespend: true, obs: { afterIdemWait: "disabled" } });
    const hits0 = innerHits(dis.fake);
    const a1 = await dis.run();
    await expectDenied(a1, dis, 403, "grant_disabled");
    const ord = dis.obs.order;
    expect(ord.indexOf("idempotency-lock")).toBeLessThan(ord.indexOf("grant-lock"));
    expect(ord.indexOf("grant-lock")).toBeLessThan(ord.indexOf("grant-check"));
    expect(ord.indexOf("grant-lock")).toBeLessThan(ord.indexOf("audit-insert"));
    expect(ord).not.toContain("operation-lock");
    expect(ord).not.toContain("idem-insert");
    expect(innerHits(dis.fake)).toBe(hits0);
    dis.obs.setAfterWait("live");
    const retried = await dis.run();
    expect(retried.status).toBe(201);
    const { request_id: _r0, ...retriedRest } = retried.body;
    expect(retriedRest).toEqual({ ...dis.stored, replayed: true });

    const rem = await seedSetup({ prespend: true, obs: { afterIdemWait: "removed" } });
    const remHits0 = innerHits(rem.fake);
    const a2 = await rem.run();
    await expectDenied(a2, rem, 403, "grant_disabled", rem.body, "denied", null);
    expect(rem.obs.order.indexOf("idempotency-lock")).toBeLessThan(
      rem.obs.order.indexOf("grant-lock"),
    );
    expect(rem.obs.order.indexOf("grant-lock")).toBeLessThan(rem.obs.order.indexOf("grant-check"));
    expect(rem.obs.order).not.toContain("operation-lock");
    expect(rem.obs.order).not.toContain("idem-insert");
    expect(innerHits(rem.fake)).toBe(remHits0);

    const EXPIRY = Date.parse("2030-01-01T00:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(EXPIRY - 1);
    const exp = await seedSetup({
      prespend: true,
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock", onIdemWait: () => void clock.mockReturnValue(EXPIRY) },
    });
    const expHits0 = innerHits(exp.fake);
    const a3 = await exp.run();
    await expectDenied(a3, exp, 403, "grant_expired");
    expect(exp.obs.order.indexOf("grant-lock")).toBeLessThan(exp.obs.order.indexOf("grant-check"));
    expect(exp.obs.order).not.toContain("operation-lock");
    expect(exp.obs.order).not.toContain("idem-insert");
    expect(innerHits(exp.fake)).toBe(expHits0);

    clock.mockReturnValue(EXPIRY - 1);
    const live = await seedSetup({
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock" },
    });
    const liveAns = await live.run();
    expect(liveAns.status).toBe(201);
    const { request_id: liveRid, ...liveRest } = liveAns.body;
    expect(liveRest).toEqual({ ...live.stored, replayed: true });
    expect(live.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "create",
        result: "replayed",
        reason: null,
        requestId: liveRid,
      },
    ]);
    expect(live.obs.auditRows).toEqual([
      {
        grant_id: GRANT_ID,
        operation: "create",
        event_key: EVENT_KEY,
        idempotency_key: live.body.idempotency_key,
        payload_digest: await digest(live.body),
        request_id: liveRid,
        result: "replayed",
        reason_code: null,
      },
    ]);

    const busy = await seedSetup({
      prespend: true,
      obs: { fault: { site: "grant-lock", code: "55P03" } },
    });
    const busyHits0 = innerHits(busy.fake);
    const a4 = await busy.run();
    await expectDenied(a4, busy, 503, "operation_busy", busy.body, "error", null);
    expect(busy.obs.order).not.toContain("idem-insert");
    expect(innerHits(busy.fake)).toBe(busyHits0);
  });

  it("keeps admission precedence over digest conflict/corrupt receipts and preserves replay/conflict contracts", async () => {
    const EXPIRY = Date.parse("2030-01-01T00:00:00.000Z");
    const s1 = await seedSetup({ obs: { afterIdemWait: "disabled" } });
    const s1Body = { ...s1.body, fields: { ...BASE_FIELDS, title: "X" } };
    await expectDenied(await s1.run(s1Body), s1, 403, "grant_disabled", s1Body);

    const clock = vi.spyOn(Date, "now").mockReturnValue(EXPIRY - 1);
    const s2 = await seedSetup({
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock", onIdemWait: () => void clock.mockReturnValue(EXPIRY) },
    });
    const s2Body = { ...s2.body, fields: { ...BASE_FIELDS, title: "X" } };
    await expectDenied(await s2.run(s2Body), s2, 403, "grant_expired", s2Body);

    const s3 = await seedSetup({ storedBody: "not json {{{", obs: { afterIdemWait: "disabled" } });
    await expectDenied(await s3.run(), s3, 403, "grant_disabled");

    const ctrl = await seedSetup({ prespend: true });
    const ctrlHits0 = innerHits(ctrl.fake);
    const [r1, r2] = [await ctrl.run(), await ctrl.run()];
    expect([r1.status, r2.status, innerHits(ctrl.fake)]).toEqual([201, 201, ctrlHits0]);
    expect(r2.body.request_id).not.toBe(r1.body.request_id);
    const { request_id: r1Id, ...r1Rest } = r1.body;
    const { request_id: r2Id, ...r2Rest } = r2.body;
    expect(r1Rest).toEqual({ ...ctrl.stored, replayed: true });
    expect(r2Rest).toEqual({ ...ctrl.stored, replayed: true });
    expect(ctrl.fake.audits).toHaveLength(2);
    expect(ctrl.obs.auditRows).toEqual([
      {
        grant_id: GRANT_ID,
        operation: "create",
        event_key: EVENT_KEY,
        idempotency_key: ctrl.body.idempotency_key,
        payload_digest: await digest(ctrl.body),
        request_id: r1Id,
        result: "replayed",
        reason_code: null,
      },
      {
        grant_id: GRANT_ID,
        operation: "create",
        event_key: EVENT_KEY,
        idempotency_key: ctrl.body.idempotency_key,
        payload_digest: await digest(ctrl.body),
        request_id: r2Id,
        result: "replayed",
        reason_code: null,
      },
    ]);
    expect([
      ctrl.effects.writeBack.mock.calls.length,
      ctrl.effects.readEvent.mock.calls.length,
    ]).toEqual([0, 0]);
    expect(ctrl.obs.order).not.toContain("event-insert");
    expect(ctrl.obs.order).not.toContain("idem-insert");

    const confBody = { ...ctrl.body, fields: { ...BASE_FIELDS, title: "Diff" } };
    const conf = await ctrl.run(confBody);
    expect([conf.status, conf.body.reason]).toEqual([409, "idempotency_conflict"]);
    expect(conf.body).not.toHaveProperty("replayed");
    expect(ctrl.obs.auditRows).toHaveLength(3);
    expect(ctrl.obs.auditRows[2]).toEqual({
      grant_id: GRANT_ID,
      operation: "create",
      event_key: EVENT_KEY,
      idempotency_key: ctrl.body.idempotency_key,
      payload_digest: await digest(confBody),
      request_id: conf.body.request_id,
      result: "conflict",
      reason_code: "idempotency_conflict",
    });
    expect(ctrl.obs.order).not.toContain("idem-insert");
    const afterConf = await ctrl.run();
    expect(afterConf.status).toBe(201);
    const { request_id: _acId, ...afterConfRest } = afterConf.body;
    expect(afterConfRest).toEqual({ ...ctrl.stored, replayed: true });

    for (const badBody of ["definitely not json {{{", JSON.stringify([1, 2])]) {
      const cor = await seedSetup({ storedBody: badBody });
      const [c1, c2] = [await cor.run(), await cor.run()];
      expect([c1.status, c1.body.reason, c2.status, c2.body.reason]).toEqual([
        409,
        "idempotency_conflict",
        409,
        "idempotency_conflict",
      ]);
      expect(c1.body).not.toHaveProperty("replayed");
      expect(c2.body).not.toHaveProperty("replayed");
      expect(c2.body.request_id).not.toBe(c1.body.request_id);
      expect(cor.obs.auditRows).toEqual([
        expect.objectContaining({
          grant_id: GRANT_ID,
          operation: "create",
          event_key: EVENT_KEY,
          request_id: c1.body.request_id,
          result: "conflict",
          reason_code: "idempotency_conflict",
        }),
        expect.objectContaining({
          grant_id: GRANT_ID,
          operation: "create",
          event_key: EVENT_KEY,
          request_id: c2.body.request_id,
          result: "conflict",
          reason_code: "idempotency_conflict",
        }),
      ]);
      expect(cor.obs.order).not.toContain("event-insert");
      expect(cor.obs.order).not.toContain("idem-insert");
    }

    const busyLookup = await seedSetup({
      obs: { fault: { site: "replay-lookup", code: "57014" } },
    });
    const busyAns = await busyLookup.run();
    expect([busyAns.status, busyAns.body.reason]).toEqual([503, "operation_busy"]);
    expect(busyAns.body).not.toHaveProperty("replayed");
    expect(busyLookup.obs.order).not.toContain("event-insert");
  });
});
