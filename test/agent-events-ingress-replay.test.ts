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

function expectDenied(
  ans: Answer,
  s: Awaited<ReturnType<typeof seedSetup>>,
  status: number,
  reason: string,
  result = "denied",
  grantId: string | null = GRANT_ID,
) {
  expect([ans.status, ans.body.reason, ans.body.replayed]).toEqual([status, reason, undefined]);
  expect(s.fake.audits).toEqual([
    { grantId, operation: "create", result, reason, requestId: ans.body.request_id },
  ]);
  expect([s.effects.writeBack.mock.calls.length, s.effects.readEvent.mock.calls.length]).toEqual([
    0, 0,
  ]);
}

describe("agent-events ingress replay (DB-free kill)", () => {
  it("replays stored/raced receipts free of inner budget, throttles fresh creates, and creates without replay flag", async () => {
    const s = await seedSetup({ prespend: true });
    const rep = await handleAgentEvent(s.fake.sql, cfg, s.body, CRED);
    expect([rep.status, rep.body.replayed]).toEqual([201, true]);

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
    expect([fresh.status, fresh.body.replayed]).toEqual([201, undefined]);
  });
});

describe("fast-replay grant revalidation and precedence", () => {
  it("revalidates disable, removal, clock expiry, and grant-lock contention after idempotency wait", async () => {
    const dis = await seedSetup({ prespend: true, obs: { afterIdemWait: "disabled" } });
    const hits0 = innerHits(dis.fake);
    const a1 = await dis.run();
    expectDenied(a1, dis, 403, "grant_disabled");
    const ord = dis.obs.order;
    expect(ord.indexOf("idempotency-lock")).toBeLessThan(ord.indexOf("grant-check"));
    expect(ord.indexOf("idempotency-lock")).toBeLessThan(ord.indexOf("grant-lock"));
    expect(ord.indexOf("grant-lock")).toBeLessThan(ord.indexOf("audit-insert"));
    expect(ord).not.toContain("operation-lock");
    expect(ord).not.toContain("idem-insert");
    expect(innerHits(dis.fake)).toBe(hits0);
    await expectSecretFree(a1, dis.fake.audits, CRED);
    dis.obs.setAfterWait("live");
    const { request_id: _r0, ...retriedRest } = (await dis.run()).body;
    expect(retriedRest).toEqual({ ...dis.stored, replayed: true });

    const rem = await seedSetup({ obs: { afterIdemWait: "removed" } });
    const a2 = await rem.run();
    expectDenied(a2, rem, 403, "grant_disabled", "denied", null);
    expect(rem.obs.order.indexOf("idempotency-lock")).toBeLessThan(
      rem.obs.order.indexOf("grant-lock"),
    );
    await expectSecretFree(a2, rem.fake.audits, CRED);

    const EXPIRY = Date.parse("2030-01-01T00:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(EXPIRY - 1);
    const exp = await seedSetup({
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock", onIdemWait: () => void clock.mockReturnValue(EXPIRY) },
    });
    const a3 = await exp.run();
    expectDenied(a3, exp, 403, "grant_expired");
    await expectSecretFree(a3, exp.fake.audits, CRED);

    clock.mockReturnValue(EXPIRY - 1);
    const live = await seedSetup({
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock" },
    });
    expect((await live.run()).body.replayed).toBe(true);
    expect(live.fake.audits[0]).toMatchObject({ result: "replayed", reason: null });

    const busy = await seedSetup({ obs: { fault: { site: "grant-lock", code: "55P03" } } });
    const a4 = await busy.run();
    expectDenied(a4, busy, 503, "operation_busy", "error", null);
    await expectSecretFree(a4, busy.fake.audits, CRED);
  });

  it("keeps admission precedence over digest conflict/corrupt receipts and preserves replay/conflict contracts", async () => {
    const EXPIRY = Date.parse("2030-01-01T00:00:00.000Z");
    const s1 = await seedSetup({ obs: { afterIdemWait: "disabled" } });
    expectDenied(
      await s1.run({ ...s1.body, fields: { ...BASE_FIELDS, title: "X" } }),
      s1,
      403,
      "grant_disabled",
    );

    const clock = vi.spyOn(Date, "now").mockReturnValue(EXPIRY - 1);
    const s2 = await seedSetup({
      grant: { expires_at: new Date(EXPIRY) },
      obs: { afterIdemWait: "clock", onIdemWait: () => void clock.mockReturnValue(EXPIRY) },
    });
    expectDenied(
      await s2.run({ ...s2.body, fields: { ...BASE_FIELDS, title: "X" } }),
      s2,
      403,
      "grant_expired",
    );

    const s3 = await seedSetup({ storedBody: "not json {{{", obs: { afterIdemWait: "disabled" } });
    expectDenied(await s3.run(), s3, 403, "grant_disabled");

    const ctrl = await seedSetup({ prespend: true });
    const [r1, r2] = [await ctrl.run(), await ctrl.run()];
    expect(r1.status).toBe(201);
    expect(r2.body.request_id).not.toBe(r1.body.request_id);
    expect(ctrl.fake.audits[0]).toMatchObject({
      grantId: GRANT_ID,
      result: "replayed",
      reason: null,
      requestId: r1.body.request_id,
    });
    expect(ctrl.obs.order).not.toContain("event-insert");
    expect(ctrl.obs.order).not.toContain("idem-insert");
    const conf = await ctrl.run({ ...ctrl.body, fields: { ...BASE_FIELDS, title: "Diff" } });
    expect([conf.status, conf.body.reason, conf.body.replayed]).toEqual([
      409,
      "idempotency_conflict",
      undefined,
    ]);
    expect(ctrl.fake.audits.at(-1)).toMatchObject({
      result: "conflict",
      reason: "idempotency_conflict",
    });
    expect((await ctrl.run()).body).toMatchObject({ ...ctrl.stored, replayed: true });

    for (const badBody of ["definitely not json {{{", JSON.stringify([1, 2])]) {
      const cor = await seedSetup({ storedBody: badBody });
      const [c1, c2] = [await cor.run(), await cor.run()];
      expect([c1.status, c2.status]).toEqual([409, 409]);
      expect(c2.body.request_id).not.toBe(c1.body.request_id);
      expect(cor.fake.audits.map((a) => [a.result, a.reason])).toEqual([
        ["conflict", "idempotency_conflict"],
        ["conflict", "idempotency_conflict"],
      ]);
      expect(cor.obs.order).not.toContain("event-insert");
      expect(cor.obs.order).not.toContain("idem-insert");
    }
  });
});
