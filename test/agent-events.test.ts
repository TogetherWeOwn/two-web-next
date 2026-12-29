// route-inventory: (none; pure + fake-store service coverage)
import { randomUUID } from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEventForm, ValidationError } from "../src/admin/validation";
import { auditOperationBusy } from "../src/agent-events/audit";
import { isIngressBusy } from "../src/agent-events/deadline";
import { INGRESS_FALLBACK_NEXT, ingressDenial } from "../src/agent-events/envelope";
import { MAX_BEARER_CREDENTIAL_LENGTH } from "../src/agent-events/ingress";
import { storedEventKey, timingSafeEqualHex } from "../src/agent-events/payload";
import { pruneAgentEventHits } from "../src/agent-events/prune-hits";
import { handleAgentEvents } from "../src/agent-events/route";
import type { Env } from "../src/env";
import {
  admitAgentEvent,
  digest,
  handleAgentEvent,
  INT4_MAX,
  INT4_MIN,
  isAgentVersion,
  PAYLOAD_TOO_DEEP_MESSAGE,
  PayloadTooDeepError,
  throttleEnvelope,
  ulid,
  validateFields,
  type Answer,
  type IngressConfig,
  type IngressEffects,
} from "../src/agent-events/service";
import {
  __resetShieldRefusalCountersForTests,
  SHIELD_REFUSAL_AUDIT_RATE,
  shieldRefusalCounters,
} from "../src/agent-events/shield";
import { sha256Hex } from "../src/bot/signer";
import {
  agentCfg,
  BASE_FIELDS,
  deepBody,
  expectBoundedBefore,
  expectBusyEnvelope,
  KEYS_429,
  liveGrant,
  makeSeededEvent,
  noFetch,
  observeFakeDb,
  type ObserveOpts,
  REFUSAL_KEYS,
  ULID_RE,
} from "./helpers/agent-events-harness";
import { type FakeAgentDb, type FakeGrant, makeFakeAgentDb } from "./helpers/fake-agent-ingress-db";

const CRED = "cred-service-unit-001";
const INITIAL_SHIELD_COUNTERS = { ...shieldRefusalCounters };
const GRANT_ID = "grant-service-unit-1";
const MAX_CAP = 2147483647;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const CC_CPS = [
  ...Array.from({ length: 0x20 }, (_, i) => i),
  ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
];
const CTRL_CHARS = ["\u0000", "\u0001", "\u0007", "\u0008", "\u001b", "\u001f", "\u007f"] as const;
const CANCEL_REFUSAL = {
  code: "event_not_open",
  reason: "event_not_open",
  message: "That event is not in a position to make this move.",
  next: "Read the event and use a move it is open for.",
};

let seq = 0;
const key = () => `svc-key-${++seq}`;
const mk = (op: unknown, rest: Record<string, unknown> = {}) => ({
  op,
  idempotency_key: key(),
  ...rest,
});
const mkC = (rest: Record<string, unknown> = {}) => mk("create", { fields: BASE_FIELDS, ...rest });
const wrappedCancel = (code: string) =>
  new DrizzleQueryError(
    "select ...",
    [],
    Object.assign(new Error("timeout"), { name: "PostgresError", code }),
  );

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("pure payload, validation, bounds, envelope, deadline, throttle, and busy redaction contracts", () => {
  it("validateFields accepts valid/minimal inputs, enforces mode/bounds/shapes, and matches parseEventForm parity", () => {
    const vf = (patch: Record<string, unknown> = {}, mode?: "create" | "update") =>
      validateFields({ ...BASE_FIELDS, ...patch }, mode);
    expect(validateFields(BASE_FIELDS)).toMatchObject({ ok: true, fields: BASE_FIELDS });
    const minimal = {
      title: BASE_FIELDS.title,
      starts_at: BASE_FIELDS.starts_at,
      ends_at: BASE_FIELDS.ends_at,
      timezone: BASE_FIELDS.timezone,
      location: BASE_FIELDS.location,
    };
    expect(validateFields(minimal)).toMatchObject({
      ok: true,
      fields: { ...minimal, game: null, description: null, capacity: null },
    });
    expect(vf({ title: `  ${"G".repeat(100)}  `, game: "   ", description: "A\nB" })).toMatchObject(
      { ok: true, fields: { title: "G".repeat(100), game: null, description: "A\nB" } },
    );
    expect(vf({ title: "👩‍💻 night" })).toMatchObject({
      ok: true,
      fields: { title: "👩‍💻 night" },
    });

    for (const raw of [null, "fields", 42, ["title"]])
      expect(validateFields(raw)).toEqual({
        ok: false,
        errors: { fields: ["An object of event `fields` is required."] },
      });
    expect(vf({ title: 7, game: { n: 1 }, starts_at: 123 })).toMatchObject({
      ok: false,
      errors: {
        title: ["The title field must be a string."],
        game: ["The game field must be a string."],
        starts_at: ["The starts_at field must be a real wall time formatted YYYY-MM-DD HH:MM."],
      },
    });
    expect(vf({ title: "   " })).toMatchObject({
      ok: false,
      errors: { title: ["The title field is required."] },
    });
    expect(vf({ location: " \t " })).toMatchObject({
      ok: false,
      errors: { location: ["The location field is required."] },
    });
    for (const f of ["title", "description", "location"] as const)
      for (const bad of ["G\u0000n", "G\u202en"])
        expect(vf({ [f]: bad })).toMatchObject({
          ok: false,
          errors: { [f]: [expect.any(String)] },
        });
    for (const b of [
      { starts_at: "2099-10-01T20:00:00+01:00" },
      { starts_at: "2026-02-30 20:00" },
      { ends_at: "2099-10-01 19:00" },
      { timezone: "Not/AZone" },
      { title: "x".repeat(101) },
      { starts_at: "2030-03-31 01:30", ends_at: "2030-03-31 03:30" },
    ])
      expect(vf(b).ok).toBe(false);

    for (const [starts_at, ends_at] of [
      ["2099-10-25 01:45", "2099-10-25 01:15"],
      ["2099-07-01 20:00", "2099-07-01 20:00"],
    ]) {
      const f = { starts_at, ends_at };
      expect(vf(f)).toMatchObject({ ok: false, errors: { ends_at: expect.any(Array) } });
      expect(vf(f, "create")).toMatchObject({ ok: false, errors: { ends_at: expect.any(Array) } });
      expect(validateFields({ ...minimal, ...f }, "update")).toMatchObject({ ok: true });
    }
    const foldUpdate = { ...minimal, starts_at: "2099-10-25 01:45", ends_at: "2099-10-25 01:15" };
    for (const b of [
      { starts_at: "2099-02-30 01:45" },
      { starts_at: "2030-03-31 01:30" },
      { timezone: "Bad/Zone" },
      { title: "A\u0000" },
      { capacity: 0 },
    ])
      expect(validateFields({ ...foldUpdate, ...b }, "update").ok).toBe(false);

    for (const c of [1, MAX_CAP, null, undefined])
      expect(vf({ capacity: c })).toMatchObject({ ok: true, fields: { capacity: c ?? null } });
    for (const c of [0, -1, 1.5, MAX_CAP + 1, Number.MAX_SAFE_INTEGER, 1e20, Infinity, NaN, "1"])
      expect(vf({ capacity: c })).toMatchObject({
        ok: false,
        errors: { capacity: [expect.any(String)] },
      });
    for (const v of [INT4_MIN, -1, 0, 1, INT4_MAX]) expect(isAgentVersion(v)).toBe(true);
    for (const v of [
      INT4_MIN - 1,
      INT4_MAX + 1,
      Number.MAX_SAFE_INTEGER,
      1.5,
      NaN,
      Infinity,
      "1",
      null,
      undefined,
      true,
      {},
    ])
      expect(isAgentVersion(v)).toBe(false);

    const parity: [string, string][] = [
      ...["title", "description", "location"].flatMap((f): [string, string][] => [
        [f, "G\u0000n"],
        [f, "G\u202en"],
        [f, "\uFEFFG"],
        [f, "G\uFEFF"],
      ]),
      ...["\u200bG", "   ", "G\tn", "👩‍💻 night", "Plain"].map((v): [string, string] => [
        "title",
        v,
      ]),
      ...["  ", "A\nB", "👩‍💻 workshop"].map((v): [string, string] => ["description", v]),
    ];
    for (const [field, value] of parity) {
      let human: Record<string, string> | null = null;
      try {
        parseEventForm({ ...BASE_FIELDS, [field]: value });
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        human = e.fields;
      }
      const m = validateFields({ ...BASE_FIELDS, [field]: value });
      if (human === null) {
        if (!m.ok) expect(Object.keys(m.errors)).not.toContain(field);
      } else {
        expect(Object.keys(human)).toEqual([field]);
        expect(m.ok).toBe(false);
        if (!m.ok) expect(Object.keys(m.errors)).toEqual(Object.keys(human));
      }
    }
  });

  it("storedEventKey, digest, PayloadTooDeepError, timingSafeEqualHex, throttleEnvelope, ingressDenial, isIngressBusy, and busy redaction", async () => {
    const embed = (ch: string) => `${"Z".repeat(12)}${ch}${"Z".repeat(13)}`;
    for (const cp of CC_CPS) expect(storedEventKey(embed(String.fromCodePoint(cp)))).toBeNull();
    for (const ch of ["\n", "\r", "\t", "\u007f", "\u001b", "\u0085"])
      for (const k of [ch + "Z".repeat(25), "Z".repeat(25) + ch, ch])
        expect(storedEventKey(k)).toBeNull();
    for (const bad of ["Z\ud800", "", "Z".repeat(27), 123, null, undefined])
      expect(storedEventKey(bad)).toBeNull();
    for (const ok of [ulid(), "Z".repeat(25), "Z".repeat(26), "human-event"])
      expect(storedEventKey(ok)).toBe(ok);

    expect(await digest({ a: 1, b: { c: 2, d: 3 } })).toBe(
      await digest({ b: { d: 3, c: 2 }, a: 1 }),
    );
    expect(await digest({ a: 1 })).not.toBe(await digest({ a: 2 }));
    expect(await digest([1, { b: 2, a: 1 }])).toBe(await digest([1, { a: 1, b: 2 }]));
    let deepErr: unknown = null;
    try {
      await digest(deepBody());
    } catch (e) {
      deepErr = e;
    }
    expect(deepErr).toBeInstanceOf(PayloadTooDeepError);
    expect((deepErr as Error).message).not.toBe(PAYLOAD_TOO_DEEP_MESSAGE);

    expect([
      timingSafeEqualHex("abcd", "abcd"),
      timingSafeEqualHex("abcd", "abce"),
      timingSafeEqualHex("ab", "abcd"),
      timingSafeEqualHex("abcd", "ab"),
      timingSafeEqualHex("", "abcd"),
    ]).toEqual([true, false, false, false, false]);

    expect(throttleEnvelope(42, "req-1")).toEqual({
      status: 429,
      body: {
        code: "rate_limited",
        reason: "rate_limited",
        message: "Too many requests. Try again in 42 seconds.",
        request_id: "req-1",
        retry_after: 42,
        next: "Wait for Retry-After, then retry with the same key.",
      },
      headers: { "Retry-After": "42" },
    });
    expect(throttleEnvelope(0, "req-2")).toMatchObject({
      body: { retry_after: 1, request_id: "req-2" },
      headers: { "Retry-After": "1" },
    });
    expect(ingressDenial("unmapped", "m", "r")).toMatchObject({
      next: INGRESS_FALLBACK_NEXT,
      request_id: "r",
    });
    for (const reason of "event_not_found event_not_open foreign_event forbidden_action grant_disabled grant_expired idempotency_conflict ingress_disabled ingress_unavailable internal_error operation_busy payload_too_deep production_guild quota_exceeded rate_limited stale_version unauthenticated validation_failed wrong_audience wrong_caller wrong_guild".split(
      " ",
    ))
      expect(ingressDenial(reason, "m", "r").next).not.toBe(INGRESS_FALLBACK_NEXT);
    expect(INITIAL_SHIELD_COUNTERS).toEqual({ credential: 0, anonymous: 0 });

    const cyc: Record<string, unknown> = { code: "0" };
    cyc.cause = cyc;
    const cycBusy: Record<string, unknown> = { code: "57014" };
    cycBusy.cause = cycBusy;
    let deep: Record<string, unknown> = { code: "57014" };
    for (let i = 0; i < 8; i++) deep = { cause: deep };
    for (const x of [
      { code: "55P03" },
      { code: "57014" },
      { cause: { code: "57014" } },
      wrappedCancel("57014"),
      wrappedCancel("55P03"),
      cycBusy,
    ])
      expect(isIngressBusy(x)).toBe(true);
    for (const x of [
      { code: "23505" },
      { code: "23503" },
      wrappedCancel("23505"),
      wrappedCancel("23503"),
      new Error("plain"),
      null,
      "55P03",
      cyc,
      deep,
    ])
      expect(isIngressBusy(x)).toBe(false);

    const rid = "01M6TET01R57014CXCETF1F6RD";
    const mkAns = (request_id = rid): Answer => ({
      status: 503,
      body: {
        code: "operation_busy",
        reason: "operation_busy",
        next: "Retry with the same idempotency key.",
        request_id,
      },
    });
    for (const okId of [rid, "01M6TET01R55P03CXCETF1F6RD"])
      expect(() => expectBusyEnvelope(mkAns(okId))).not.toThrow();
    for (const badId of ["", rid.slice(1), `${rid}0`, "01M6TET01R57014CXCETF1F6RI"])
      expect(() => expectBusyEnvelope(mkAns(badId))).toThrow();
    for (const diag of ["pg_sleep", "57014", "55P03", "Drizzle", "PostgresError"]) {
      const base = mkAns();
      expect(() =>
        expectBusyEnvelope({ ...base, body: { ...base.body, message: diag } }),
      ).toThrow();
      expect(() => expectBusyEnvelope({ ...base, headers: { "X-Diagnostic": diag } })).toThrow();
    }
  });
});

describe("control bytes, audit fallback, payload_too_deep, guild_id type, cancel-past, and dispatch grant locks", () => {
  async function mkCtx(
    grant: FakeGrant | null = liveGrant({ id: GRANT_ID }),
    ov: Partial<IngressConfig> = {},
    obsOpts: ObserveOpts = {},
  ) {
    noFetch();
    const fake = makeFakeAgentDb();
    if (grant) await fake.addGrant(CRED, grant);
    const obs = observeFakeDb(fake, { pgTextNul: true, ...obsOpts });
    const call = (body: unknown, cred: string | null = CRED, eff: IngressEffects = {}) =>
      handleAgentEvent(obs.sql, agentCfg(ov), body, cred, null, eff);
    return { fake, obs, call };
  }
  function assertClean(fake: FakeAgentDb, obs: ReturnType<typeof observeFakeDb>) {
    for (const a of obs.auditAttempts)
      for (const v of a.values) if (typeof v === "string") expect(v).not.toMatch(CTRL_RE);
    for (const a of fake.audits) expect(a.operation).not.toMatch(CTRL_RE);
  }

  it("blocks control bytes across placements/ops/deny paths, sanitises fallbacks, enforces deep body & cred length", async () => {
    const { fake, obs, call } = await mkCtx();
    const check422 = (a: Answer) => {
      expect(a.status).toBe(422);
      expect(a.body).toMatchObject({
        reason: "validation_failed",
        message: expect.any(String),
        request_id: expect.any(String),
      });
      expect(a.body).not.toHaveProperty("replayed");
      expect(JSON.stringify(a.body)).not.toContain(CRED);
    };
    for (const k of [...CTRL_CHARS.map((c) => `x${c}y`), "\u0000", "\u0000a", "a\u0000"])
      check422(await call(mkC({ idempotency_key: k })));
    for (const op of [
      ...CTRL_CHARS.map((c) => `cre${c}ate`),
      "\u0000create",
      "create\u0000",
      "read\u0000x",
    ])
      check422(await call(mk(op, { idempotency_key: "op-n", fields: BASE_FIELDS })));
    for (const op of ["read", "update", "publish", "cancel"] as const)
      check422(
        await call(mk(op, { idempotency_key: "x\u0000y", version: 1, fields: BASE_FIELDS })),
      );
    check422(await call(mk("cre\u0000ate", { idempotency_key: "x\u0000y", fields: BASE_FIELDS })));
    assertClean(fake, obs);
    const noKey = await call({ op: "create", fields: BASE_FIELDS });
    check422(noKey);
    const created = await call(mkC({ idempotency_key: "op-n" }));
    expect(created.status).toBe(201);
    expect(created.body).not.toHaveProperty("replayed");

    const repCtx = await mkCtx();
    const validBody = mkC({ idempotency_key: "stored-ok" });
    repCtx.fake.seedReplay(GRANT_ID, "stored-ok", {
      payload_digest: await digest(validBody),
      status: 201,
      body: JSON.stringify({ event_key: "AAAAAAAAAAAAAAAAAAAAAAAAAA", status: "draft" }),
      event_key: "AAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    check422(await repCtx.call(mkC({ idempotency_key: "x\u0000y" })));
    const repOk = await repCtx.call(validBody);
    expect([repOk.status, repOk.body.replayed]).toEqual([201, true]);

    const denyCases: [FakeGrant | null, string | null, boolean?][] = [
      [null, null],
      [null, CRED],
      ...[
        { agent_id: "other" },
        { guild_id: "other" },
        { disabled_at: new Date() },
        { expires_at: new Date(Date.now() - 60_000) },
      ].map((p): [FakeGrant, string] => [liveGrant({ id: GRANT_ID, ...p }), CRED]),
      [liveGrant({ id: GRANT_ID }), CRED, true],
    ];
    for (const [g, c, spend] of denyCases) {
      const ctx = await mkCtx(g);
      if (spend) {
        ctx.fake.prespend(`mutating:${GRANT_ID}`);
        ctx.fake.prespend("service-mutating");
      }
      check422(await ctx.call(mkC({ idempotency_key: "x\u0000y" }), c));
      check422(
        await ctx.call(mk("cre\u0000ate", { idempotency_key: "ok", fields: BASE_FIELDS }), c),
      );
      assertClean(ctx.fake, ctx.obs);
    }

    for (const k of ["café:proof_01.rev-2", "k".repeat(255)]) {
      const ok = await (await mkCtx()).call(mkC({ idempotency_key: k }));
      expect(ok.status).toBe(201);
      expect(ok.body).not.toHaveProperty("replayed");
    }
    const fallbacks: [Partial<IngressConfig>, Record<string, unknown>, number, string][] = [
      [{}, mk(5, { idempotency_key: "x\u0000y", fields: BASE_FIELDS }), 422, "validation_failed"],
      [
        {},
        mk("cre\u0000ate", { idempotency_key: "a".repeat(256), fields: BASE_FIELDS }),
        422,
        "validation_failed",
      ],
      [
        { enabled: false },
        mk("cre\u0000ate", { idempotency_key: "x\u0000y", fields: BASE_FIELDS }),
        404,
        "ingress_disabled",
      ],
    ];
    for (const [ov, b, st, reason] of fallbacks) {
      const fx = await mkCtx(liveGrant({ id: GRANT_ID }), ov);
      const ans = await fx.call(b);
      expect([ans.status, ans.body.reason]).toEqual([st, reason]);
      expect(fx.fake.audits).toEqual([expect.objectContaining({ operation: "unknown", reason })]);
      assertClean(fx.fake, fx.obs);
    }

    const deep = await (await mkCtx()).call(deepBody("deep-1"));
    expect([deep.status, deep.body.reason, deep.body.message]).toEqual([
      422,
      "payload_too_deep",
      "The request body nests deeper than 100 levels.",
    ]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(0);
    const f5 = await mkCtx();
    const over = await f5.call(mk("create"), "x".repeat(MAX_BEARER_CREDENTIAL_LENGTH + 1));
    expect([over.status, f5.fake.hits.length]).toEqual([401, 0]);
    expect(over.body.request_id).toMatch(ULID_RE);
    expect(warn).toHaveBeenCalledWith("agent-events.ingress.pre_auth_refusal", {
      request_id: over.body.request_id,
    });
  });

  it("refuses non-string guild_id without coercion, keeps precedence, and handles cancel-past vs open/cancelled", async () => {
    const GUILD = "12345";
    const gCfg = agentCfg({ stagingGuildId: GUILD, productionGuildId: "99999" });
    const nullConv = JSON.parse('{"toString":null,"valueOf":null}');
    const badGuilds: unknown[] = [
      [GUILD],
      [[GUILD]],
      ["99999"],
      [],
      12345,
      99999,
      true,
      false,
      {},
      { guild_id: GUILD },
      "99999",
      "",
      ` ${GUILD} `,
      nullConv,
      new String(GUILD),
      { toString: () => GUILD },
      { valueOf: () => GUILD },
      {
        toString: () => {
          throw new Error("boom");
        },
      },
    ];
    for (const val of badGuilds) {
      const fetchSpy = noFetch();
      const fake = makeFakeAgentDb();
      await fake.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: GUILD }));
      const eff = {
        writeBack: vi.fn(async () => {}),
        readEvent: vi.fn(async () => ({ ok: false as const, code: "fixture" })),
      };
      const a = await handleAgentEvent(fake.sql, gCfg, mkC({ guild_id: val }), CRED, null, eff);
      expect([a.status, a.body.reason]).toEqual([403, "wrong_guild"]);
      expect(a.body).toMatchObject({
        message: expect.any(String),
        request_id: expect.any(String),
      });
      expect(Object.keys(a.body).sort()).toEqual(REFUSAL_KEYS);
      expect(JSON.stringify(a.body)).not.toContain(CRED);
      expect(fake.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "create",
          result: "denied",
          reason: "wrong_guild",
          requestId: a.body.request_id,
        },
      ]);
      expect(fake.hits).toHaveLength(1);
      expect(fake.hits[0]!.bucket).toMatch(/^shield:/);
      expect([
        eff.writeBack.mock.calls.length,
        eff.readEvent.mock.calls.length,
        fetchSpy.mock.calls.length,
      ]).toEqual([0, 0, 0]);
    }

    const snowCfg = agentCfg({ stagingGuildId: agentCfg().stagingGuildId });
    const snowFake = makeFakeAgentDb();
    await snowFake.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: snowCfg.stagingGuildId }));
    const snowBad = await handleAgentEvent(
      snowFake.sql,
      snowCfg,
      mkC({ guild_id: 1545644954272137297 }),
      CRED,
    );
    expect([snowBad.status, snowBad.body.reason]).toEqual([403, "wrong_guild"]);
    expect(Object.keys(snowBad.body).sort()).toEqual(REFUSAL_KEYS);
    expect(snowFake.audits).toHaveLength(1);
    const snowOk = await handleAgentEvent(
      snowFake.sql,
      snowCfg,
      mkC({ guild_id: snowCfg.stagingGuildId }),
      CRED,
    );
    expect(snowOk.status).toBe(201);
    expect(snowOk.body).not.toHaveProperty("replayed");

    for (const hostile of [[GUILD], 12345, nullConv]) {
      const fr = makeFakeAgentDb();
      await fr.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: GUILD }));
      const ik = key();
      expect(
        (
          await handleAgentEvent(
            fr.sql,
            gCfg,
            mkC({ idempotency_key: ik, guild_id: hostile }),
            CRED,
          )
        ).status,
      ).toBe(403);
      const okRetry = await handleAgentEvent(
        fr.sql,
        gCfg,
        mkC({ idempotency_key: ik, guild_id: GUILD }),
        CRED,
      );
      expect(okRetry.status).toBe(201);
      expect(okRetry.body).not.toHaveProperty("replayed");
    }

    const f = makeFakeAgentDb();
    await f.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: GUILD }));
    const sendG = (ik: string, guild_id: unknown) =>
      handleAgentEvent(f.sql, gCfg, mkC({ idempotency_key: ik, guild_id }), CRED);
    const k = key();
    expect((await sendG(k, GUILD)).status).toBe(201);
    const hostAgainstRep = await sendG(k, [GUILD]);
    expect([hostAgainstRep.status, hostAgainstRep.body.reason]).toEqual([403, "wrong_guild"]);
    expect(f.audits.at(-1)).toMatchObject({ result: "denied", reason: "wrong_guild" });
    const repSurvives = await sendG(k, GUILD);
    expect([repSurvives.status, repSurvives.body.replayed]).toEqual([201, true]);
    f.prespend(`mutating:${GRANT_ID}`);
    f.prespend("service-mutating");
    const innerBefore = f.hits.filter((h) => !h.bucket.startsWith("shield:")).length;
    const spentHostile = await sendG(key(), [GUILD]);
    expect([spentHostile.status, spentHostile.body.reason]).toEqual([403, "wrong_guild"]);
    expect(f.hits.filter((h) => !h.bucket.startsWith("shield:")).length).toBe(innerBefore);

    for (const body of [
      mkC({ guild_id: GUILD }),
      mkC(),
      mkC({ guild_id: undefined }),
      mkC({ guild_id: null }),
    ]) {
      const f2 = makeFakeAgentDb();
      await f2.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: GUILD }));
      const ans = await handleAgentEvent(f2.sql, gCfg, body, CRED);
      expect(ans.status).toBe(201);
      expect(ans.body).not.toHaveProperty("replayed");
      expect(f2.hits.filter((h) => !h.bucket.startsWith("shield:")).length).toBeGreaterThan(0);
    }
    const prec: [Partial<FakeGrant> | null, string | null, string, unknown, number, string][] = [
      [null, "nope", "create", nullConv, 401, "unauthenticated"],
      [{}, null, "create", nullConv, 401, "unauthenticated"],
      [{ agent_id: "other" }, CRED, "create", [GUILD], 403, "wrong_caller"],
      [{ guild_id: "third" }, CRED, "create", [GUILD], 403, "wrong_audience"],
      [{ disabled_at: new Date() }, CRED, "create", [GUILD], 403, "grant_disabled"],
      [{ expires_at: new Date(Date.now() - 60_000) }, CRED, "create", 12345, 403, "grant_expired"],
      [{}, CRED, "delete", [GUILD], 403, "forbidden_action"],
    ];
    for (const [patch, cred, op, gidVal, status, reason] of prec) {
      const fp = makeFakeAgentDb();
      if (patch) await fp.addGrant(CRED, liveGrant({ id: GRANT_ID, guild_id: GUILD, ...patch }));
      const r = await handleAgentEvent(
        fp.sql,
        gCfg,
        mk(op, { guild_id: gidVal, fields: BASE_FIELDS }),
        cred,
      );
      expect([r.status, r.body.reason]).toEqual([status, reason]);
      expect(typeof r.body.request_id).toBe("string");
      if (status === 401) {
        expect(fp.audits).toEqual([]);
        expect(fp.hits.filter((h) => !h.bucket.startsWith("shield:"))).toHaveLength(0);
      }
    }

    const runCancel = async (status: "draft" | "published" | "cancelled" | "past") => {
      noFetch();
      const fake = makeFakeAgentDb();
      await fake.addGrant(CRED, liveGrant({ id: GRANT_ID }));
      const row = makeSeededEvent({ agent_grant_id: GRANT_ID, status });
      const obs = observeFakeDb(fake, { seededEvent: row });
      const wbs: { eventKey: string; status: string }[] = [];
      const ans = await handleAgentEvent(
        obs.sql,
        agentCfg(),
        { op: "cancel", idempotency_key: randomUUID(), event_key: row.event_key },
        CRED,
        null,
        {
          writeBack: async (wb) => {
            await new Promise((r) => setTimeout(r, 10));
            wbs.push(wb);
          },
        },
      );
      return { fake, row, wbs, ans };
    };
    const past = await runCancel("past");
    expect(past.ans.status).toBe(409);
    expect(past.ans.body).toEqual({ ...CANCEL_REFUSAL, request_id: expect.any(String) });
    expect([past.row.status, past.row.updates, past.fake.audits.length, past.wbs.length]).toEqual([
      "past",
      0,
      0,
      0,
    ]);
    for (const open of ["draft", "published"] as const) {
      const r = await runCancel(open);
      expect(r.ans.status).toBe(200);
      expect(r.ans.body).toMatchObject({
        event_key: r.row.event_key,
        status: "cancelled",
        request_id: expect.any(String),
      });
      expect([r.row.status, r.row.updates]).toEqual(["cancelled", 1]);
      expect(r.wbs).toEqual([{ eventKey: r.row.event_key, status: "cancelled" }]);
      expect(r.fake.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "cancel",
          result: "ok",
          reason: null,
          requestId: r.ans.body.request_id,
        },
      ]);
    }
    const can = await runCancel("cancelled");
    expect(can.ans.status).toBe(409);
    expect(can.ans.body).toEqual({ ...CANCEL_REFUSAL, request_id: expect.any(String) });
    expect([can.row.updates, can.wbs.length]).toEqual([0, 0]);
    expect(can.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "cancel",
        result: "denied",
        reason: "event_not_open",
        requestId: can.ans.body.request_id,
      },
    ]);
  });

  it("locks the grant row before reading it and enforces final dispatch grant checks across all five operations", async () => {
    const createOk = await mkCtx();
    const okAns = await createOk.call(mkC());
    expect(okAns.status).toBe(201);
    expect(createOk.obs.order).toContain("grant-lock");
    expect(createOk.obs.order.indexOf("grant-lock")).toBeLessThan(
      createOk.obs.order.lastIndexOf("grant-check"),
    );

    const createLockBusy = await mkCtx(
      liveGrant({ id: GRANT_ID }),
      {},
      {
        fault: { site: "grant-lock", code: "55P03" },
      },
    );
    const lockBusyAns = await createLockBusy.call(mkC());
    expectBusyEnvelope(lockBusyAns);
    expect(createLockBusy.obs.count("event-insert")).toBe(0);

    for (const [mode, reason] of [
      ["disabled", "grant_disabled"],
      ["expired", "grant_expired"],
    ] as const) {
      const cCtx = await mkCtx(
        liveGrant({ id: GRANT_ID }),
        {},
        {
          onGrantCheck: (n) => (n >= 2 ? mode : "live"),
        },
      );
      const cAns = await cCtx.call(mkC());
      expect([cAns.status, cAns.body.reason]).toEqual([403, reason]);
      expect(cAns.body).not.toHaveProperty("replayed");
      expect(cCtx.obs.order.indexOf("grant-lock")).toBeLessThan(
        cCtx.obs.order.lastIndexOf("grant-check"),
      );
      expect([cCtx.obs.count("event-insert"), cCtx.obs.count("idem-insert")]).toEqual([0, 0]);
      expect(cCtx.fake.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "create",
          result: "denied",
          reason,
          requestId: cAns.body.request_id,
        },
      ]);

      for (const op of ["read", "update", "publish", "cancel"] as const) {
        const row = makeSeededEvent({
          agent_grant_id: GRANT_ID,
          status: op === "publish" ? "draft" : "published",
        });
        const opCtx = await mkCtx(
          liveGrant({ id: GRANT_ID }),
          {},
          {
            seededEvent: row,
            onGrantCheck: (n) => (n >= 2 ? mode : "live"),
          },
        );
        const wb = vi.fn(async () => {});
        const rd = vi.fn(async () => ({ ok: false as const, code: "fixture" }));
        const opAns = await opCtx.call(
          mk(op, { event_key: row.event_key, version: 1, fields: BASE_FIELDS }),
          CRED,
          { writeBack: wb, readEvent: rd },
        );
        expect([opAns.status, opAns.body.reason]).toEqual([403, reason]);
        expect(opAns.body).not.toHaveProperty("replayed");
        expect(opCtx.obs.order.indexOf("grant-lock")).toBeLessThan(
          opCtx.obs.order.lastIndexOf("grant-check"),
        );
        expect([row.updates, wb.mock.calls.length, rd.mock.calls.length]).toEqual([0, 0, 0]);
        expect(opCtx.obs.count("idem-insert")).toBe(0);
        expect(opCtx.fake.audits).toEqual([
          {
            grantId: GRANT_ID,
            operation: op,
            result: "denied",
            reason,
            requestId: opAns.body.request_id,
          },
        ]);
      }
    }
  });
});

describe("outer shield buckets, 429 correlation, sampled/bounded audits, and prune lock skip", () => {
  beforeEach(() => __resetShieldRefusalCountersForTests());

  it("buckets IPs (/64) and credentials, correlates 429s, samples/bounds shield audits, warns cleanly, and skips prune without lock", async () => {
    const ipBuckets: [string | null, string][] = [
      ["2001:db8:abcd:1234::1", "shield:ip:2001:db8:abcd:1234::/64"],
      ["2001:db8:abcd:1234:ffff:eeee:dddd:cccc", "shield:ip:2001:db8:abcd:1234::/64"],
      ["2001:0DB8:0000:0000:0000:0000:0000:0001", "shield:ip:2001:db8:0:0::/64"],
      ["::ffff:192.0.2.1", "shield:ip:192.0.2.1"],
      ["198.51.100.7", "shield:ip:198.51.100.7"],
      ["not-an-ip", "shield:ip:not-an-ip"],
      [null, "shield:ip:unknown"],
    ];
    for (const [ip, bucket] of ipBuckets) {
      const f = makeFakeAgentDb();
      expect("handle" in (await admitAgentEvent(f.sql, agentCfg(), null, ip))).toBe(true);
      expect(f.hits.map((h) => h.bucket)).toEqual([bucket]);
    }
    const credHash = `shield:${await sha256Hex(CRED)}`;
    for (const ip of ["2001:db8:abcd:1234::1", "198.51.100.7", null]) {
      const f = makeFakeAgentDb();
      expect("handle" in (await admitAgentEvent(f.sql, agentCfg(), CRED, ip))).toBe(true);
      expect(f.hits.map((h) => h.bucket)).toEqual([credHash]);
    }

    const bf = makeFakeAgentDb();
    const hitB = (ip: string) =>
      handleAgentEvent(bf.sql, agentCfg({ routePerMinute: 2 }), mk("create"), null, ip);
    const bAns: Answer[] = [];
    for (const ip of [
      "2001:db8:abcd:1234::1",
      "2001:db8:abcd:1234:ffff::2",
      "2001:db8:abcd:1234::3",
      "2001:db8:abcd:1235::1",
    ])
      bAns.push(await hitB(ip));
    expect(bAns.map((a) => a.status)).toEqual([401, 401, 429, 401]);
    expect(bAns[0]!.body.request_id).toMatch(ULID_RE);
    expect([bAns[2]!.body.reason, bAns[2]!.headers?.["Retry-After"]]).toEqual([
      "rate_limited",
      String(bAns[2]!.body.retry_after),
    ]);
    expect(bf.hits.map((h) => h.bucket)).toEqual([
      "shield:ip:2001:db8:abcd:1234::/64",
      "shield:ip:2001:db8:abcd:1234::/64",
      "shield:ip:2001:db8:abcd:1235::/64",
    ]);
    expect(bf.audits).toEqual([]);

    __resetShieldRefusalCountersForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rand = vi.spyOn(Math, "random").mockReturnValue(SHIELD_REFUSAL_AUDIT_RATE);
    const obs = observeFakeDb(makeFakeAgentDb());
    const sCfg = agentCfg({ routePerMinute: 1, lockWaitMs: 37.8 });
    const hit = (cred: string | null, ip: string) =>
      handleAgentEvent(obs.sql, sCfg, mk("create"), cred, ip);

    const admit1 = await hit(null, "198.51.100.30");
    expect(admit1.status).toBe(401);
    expect(admit1.body.request_id).toMatch(ULID_RE);
    expect(warn).not.toHaveBeenCalled();
    rand.mockReturnValue(0);
    const locksBefore = obs.count("lock");
    const stmtsBefore = obs.stmts.filter((s) => s.kind !== "setting").length;
    const hitsBefore = obs.count("hit-insert");
    const lookupsBefore = obs.count("grant-lookup");
    const a1 = await hit(null, "198.51.100.30");
    expect(obs.count("lock") - locksBefore).toBe(1);
    expect(obs.count("hit-insert") - hitsBefore).toBe(0);
    expect(obs.count("grant-lookup") - lookupsBefore).toBe(0);
    expect(obs.stmts.filter((s) => s.kind !== "setting").length - stmtsBefore).toBeLessThanOrEqual(
      6,
    );
    expectBoundedBefore(
      obs.auditAttempts[0]!.scope,
      37.8,
      ["audit-insert"],
      "shield-refusal-audit",
    );
    rand.mockReturnValue(SHIELD_REFUSAL_AUDIT_RATE);
    expect((await hit(null, "203.0.113.31")).status).toBe(401);
    rand.mockReturnValue(0);
    const a2 = await hit(null, "203.0.113.31");
    expect([a1.status, a2.status]).toEqual([429, 429]);
    expect(a1.headers?.["Retry-After"]).toBe(String(a1.body.retry_after));
    expect(Object.keys(a1.body).sort()).toEqual(KEYS_429);
    expect(a1.body.request_id).toMatch(ULID_RE);
    expect(a2.body.request_id).not.toBe(a1.body.request_id);

    const credAnswers: Answer[] = [];
    for (const [c, ip] of [
      ["sh-cred-a", "198.51.100.30"],
      ["sh-cred-b", "203.0.113.31"],
    ] as const) {
      rand.mockReturnValue(SHIELD_REFUSAL_AUDIT_RATE);
      expect((await hit(c, ip)).status).toBe(401);
      rand.mockReturnValue(0);
      const lkp = obs.count("grant-lookup");
      const hts = obs.count("hit-insert");
      const ans = await hit(c, ip);
      expect(ans.status).toBe(429);
      expect([obs.count("grant-lookup") - lkp, obs.count("hit-insert") - hts]).toEqual([0, 0]);
      credAnswers.push(ans);
    }
    const [c1, c2] = credAnswers as [Answer, Answer];
    expect(shieldRefusalCounters).toEqual({ credential: 2, anonymous: 2 });
    expect(warn.mock.calls).toEqual([
      ["agent-events.shield.refused", { bucket_class: "anonymous", outcome: "rate_limited" }],
      ["agent-events.shield.refused", { bucket_class: "anonymous", outcome: "rate_limited" }],
      ["agent-events.shield.refused", { bucket_class: "credential", outcome: "rate_limited" }],
      ["agent-events.shield.refused", { bucket_class: "credential", outcome: "rate_limited" }],
    ]);

    const rows = obs.auditRows.filter((r) => r.reason_code === "rate_limited");
    expect(rows).toHaveLength(4);
    const expectedIds = [
      a1.body.request_id,
      a2.body.request_id,
      c1.body.request_id,
      c2.body.request_id,
    ];
    expect(rows.map((r) => r.request_id)).toEqual(expectedIds);
    expect(new Set(expectedIds).size).toBe(4);
    for (const r of rows) {
      expect(r).toMatchObject({ grant_id: null, result: "denied", reason_code: "rate_limited" });
      expect(r.request_id).toMatch(ULID_RE);
    }
    const { request_id: _x, ...r0 } = rows[0]!;
    const { request_id: _y, ...r1 } = rows[1]!;
    const { request_id: _z, payload_digest: _d2, ...r2 } = rows[2]!;
    const { request_id: _w, payload_digest: _d3, ...r3 } = rows[3]!;
    expect(r0).toEqual(r1);
    expect(r2).toEqual(r3);
    expect(r2).not.toEqual(r0);
    expect(rows[2]!.payload_digest).toBe(await sha256Hex("sh-cred-a"));
    expect(rows[3]!.payload_digest).toBe(await sha256Hex("sh-cred-b"));

    rand.mockReturnValue(SHIELD_REFUSAL_AUDIT_RATE);
    const [aud0, lkp0, hit0] = [
      obs.count("audit-insert"),
      obs.count("grant-lookup"),
      obs.count("hit-insert"),
    ];
    for (let i = 0; i < 4; i++) expect((await hit(null, "198.51.100.30")).status).toBe(429);
    expect([obs.count("audit-insert"), obs.count("grant-lookup"), obs.count("hit-insert")]).toEqual(
      [aud0, lkp0, hit0],
    );
    expect([shieldRefusalCounters.anonymous, warn.mock.calls.length]).toEqual([6, 8]);
    expect(JSON.stringify({ rows, warns: warn.mock.calls })).not.toMatch(
      /sh-cred-a|sh-cred-b|198\.51\.100\.30|203\.0\.113\.31|shield:ip:/,
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(await sha256Hex("sh-cred-a"));
    expect((await hit(null, "203.0.113.99")).status).toBe(401);

    rand.mockReturnValue(0);
    for (const code of ["55P03", "57014"]) {
      const o = observeFakeDb(makeFakeAgentDb(), { fault: { site: "shield-audit", code } });
      const sendS = () => handleAgentEvent(o.sql, sCfg, mk("create"), null, "198.51.100.70");
      expect((await sendS()).status).toBe(401);
      const r = await sendS();
      expectBusyEnvelope(r);
      expect(o.auditRows.filter((row) => row.reason_code === "rate_limited")).toHaveLength(0);
      expect(o.count("hit-insert")).toBe(1);
      const sets = o.stmts
        .filter((s) => s.kind === "setting")
        .map((s) => s.text)
        .join("\n");
      expect(sets).toContain("lock_timeout");
      expect(sets).toContain("statement_timeout");
      expect(sets).toContain("37ms");
    }
    const oErr = observeFakeDb(makeFakeAgentDb(), {
      fault: { site: "shield-audit", code: "23505" },
    });
    const sendE = () => handleAgentEvent(oErr.sql, sCfg, mk("create"), null, "198.51.100.72");
    expect((await sendE()).status).toBe(401);
    await expect(sendE()).rejects.toMatchObject({ code: "23505" });

    for (const bucket of [`mutating:${GRANT_ID}`, "service-mutating"]) {
      const fi = makeFakeAgentDb();
      await fi.addGrant(CRED, liveGrant({ id: GRANT_ID }));
      fi.prespend(bucket);
      const ans = await handleAgentEvent(fi.sql, agentCfg(), mkC(), CRED);
      expect(ans.status).toBe(429);
      expect(ans.headers?.["Retry-After"]).toBe(String(ans.body.retry_after));
      expect(fi.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "create",
          result: "denied",
          reason: "rate_limited",
          requestId: ans.body.request_id,
        },
      ]);
    }
    const oPrune = observeFakeDb(makeFakeAgentDb(), { tryLockGot: false });
    await pruneAgentEventHits(oPrune.sql);
    expect(oPrune.count("prune-delete")).toBe(0);
  });
});

describe("statement-timeout acceptance, review follow-up, and busy-audit bounds (fake transactions)", () => {
  const createBody = { op: "create", idempotency_key: "st-key-1", fields: BASE_FIELDS };
  async function stSetup(opts: ObserveOpts = {}) {
    const fake = makeFakeAgentDb();
    await fake.addGrant(CRED, liveGrant({ id: GRANT_ID }));
    const obs = observeFakeDb(fake, opts);
    const call = (
      body: unknown = createBody,
      ov: Partial<IngressConfig> = {},
      eff: IngressEffects = {},
    ) => handleAgentEvent(obs.sql, agentCfg({ lockWaitMs: 37.8, ...ov }), body, CRED, null, eff);
    return { fake, obs, call };
  }

  it.each([37.8, 81.2, 0.4])(
    "installs derived lock & statement deadlines before work without leaking settings (lockWaitMs=%s)",
    async (wait) => {
      const { fake, obs, call } = await stSetup(
        wait === 37.8 ? { delaySettingMs: 10, delayAuditMs: 15 } : {},
      );
      const created = await call(createBody, { lockWaitMs: wait });
      expect(created.status).toBe(201);
      expect(fake.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "create",
          requestId: created.body.request_id,
          result: "ok",
          reason: null,
        },
      ]);
      const innerScope = obs.scopeWithLock("agent-event-hits:mutating:");
      expectBoundedBefore(obs.scopeWithLock("agent-event-hits:shield:"), wait, ["lock"], "shield");
      expectBoundedBefore(obs.first("grant-lookup")?.scope, wait, ["grant-lookup"], "grant");
      expectBoundedBefore(obs.first("replay-lookup")?.scope, wait, ["replay-lookup"], "replay");
      expectBoundedBefore(innerScope, wait, ["lock"], "inner");
      expectBoundedBefore(
        obs.scopeWithLock("agent-event-idempotency:"),
        wait,
        ["lock"],
        "operation",
      );
      for (const kind of ["grant-lookup", "replay-lookup"] as const) {
        const sc = obs.first(kind)!.scope!;
        expect([sc.locks.length, sc.events.filter((e) => e.kind === "hit-insert").length]).toEqual([
          0, 0,
        ]);
      }
      expect(obs.first("replay-lookup")!.scope!.id).toBeLessThan(innerScope!.id);
      expect(
        obs.stmts.filter(
          (s) => s.kind === "setting" && s.scope === null && s.text.includes("LOCAL"),
        ),
      ).toEqual([]);
      expect(
        obs.stmts.filter(
          (s) =>
            s.kind === "setting" &&
            /idle_in_transaction_session_timeout|transaction_timeout/.test(s.text),
        ),
      ).toEqual([]);
      expect([obs.active(), fake.hits.length, obs.count("idem-insert")]).toEqual([0, 3, 1]);
    },
  );

  it("maps 57014/55P03 & wrapped Drizzle errors across all tx sites, vanished grants, deny audits, slow read, and busy-audit layers", async () => {
    const denyOk = await stSetup();
    const denyRes = await denyOk.call(createBody, { callerAgentId: "other" });
    expect([denyRes.status, denyRes.body.reason]).toEqual([403, "wrong_caller"]);
    expectBoundedBefore(denyOk.obs.auditAttempts[0]!.scope, 37.8, ["audit-insert"], "deny-audit");
    expect(denyOk.obs.auditAttempts[0]!.scope!.locks).toEqual([]);
    expect(denyOk.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "create",
        requestId: denyRes.body.request_id,
        result: "denied",
        reason: "wrong_caller",
      },
    ]);
    expect(denyOk.obs.active()).toBe(0);

    const sites = [
      ["shield-count", null, "unknown", 0],
      ["grant-lookup", null, "unknown", 1],
      ["replay-lookup", GRANT_ID, "create", 1],
      ["inner-count", GRANT_ID, "create", 1],
      ["operation-work", GRANT_ID, "create", 3],
      ["deny-audit", GRANT_ID, "create", 1, { callerAgentId: "other" }],
    ] as const;
    for (const [site, gid, op, hits, ov] of sites) {
      for (const code of ["57014", "55P03"]) {
        const ctx = await stSetup({ fault: { site, code } });
        const ans = await ctx.call(createBody, ov);
        expectBusyEnvelope(ans);
        expect(ctx.fake.audits).toEqual([
          {
            grantId: gid,
            operation: op,
            requestId: ans.body.request_id,
            result: "error",
            reason: "operation_busy",
          },
        ]);
        if (site === "replay-lookup") {
          expect(ctx.obs.auditAttempts[0]!.values[3]).toBe(createBody.idempotency_key);
          expect(ctx.obs.auditAttempts[0]!.values[4]).toEqual(
            expect.stringMatching(/^[a-f0-9]{64}$/),
          );
        }
        if (site === "deny-audit") {
          expect(ctx.obs.auditAttempts).toHaveLength(2);
          expect(ctx.obs.auditAttempts[1]!.values[5]).toBe(ctx.obs.auditAttempts[0]!.values[5]);
          expect(ans.body.request_id).toBe(ctx.obs.auditAttempts[0]!.values[5]);
        }
        expect([ctx.fake.hits.length, ctx.obs.count("idem-insert"), ctx.obs.active()]).toEqual([
          hits,
          0,
          0,
        ]);
      }
    }

    for (const code of ["57014", "55P03"]) {
      const ctx = await stSetup({ fault: { site: "operation-work", error: wrappedCancel(code) } });
      const ans = await ctx.call();
      expectBusyEnvelope(ans);
      expect(ctx.fake.audits).toEqual([
        {
          grantId: GRANT_ID,
          operation: "create",
          requestId: ans.body.request_id,
          result: "error",
          reason: "operation_busy",
        },
      ]);
    }

    const vanished = await stSetup({
      fault: { site: "replay-lookup", code: "57014" },
      deleteGrantOnReplay: GRANT_ID,
    });
    const vanishedAns = await vanished.call();
    expectBusyEnvelope(vanishedAns);
    expect(vanished.fake.audits).toEqual([
      {
        grantId: null,
        operation: "create",
        requestId: vanishedAns.body.request_id,
        result: "error",
        reason: "operation_busy",
      },
    ]);

    const directFake = makeFakeAgentDb();
    expect(
      await auditOperationBusy(
        directFake.sql,
        37.8,
        liveGrant({ id: "grant-never-provisioned" }),
        "create",
        null,
        "busy-vanished-key",
        "0".repeat(64),
        "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      ),
    ).toBe("audited");
    expect(directFake.audits).toEqual([
      {
        grantId: null,
        operation: "create",
        requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        result: "error",
        reason: "operation_busy",
      },
    ]);

    const deepFault = await stSetup({ fault: { site: "deny-deep-audit", code: "57014" } });
    const deepAns = await deepFault.call(deepBody());
    expectBusyEnvelope(deepAns);
    expect(deepFault.obs.auditAttempts).toHaveLength(2);
    expect(deepFault.obs.auditAttempts[0]!.scope!.locks).toEqual([]);
    expectBoundedBefore(deepFault.obs.auditAttempts[0]!.scope, 37.8, ["audit-insert"], "deep-deny");
    expect(deepFault.obs.auditAttempts[1]!.values[5]).toBe(
      deepFault.obs.auditAttempts[0]!.values[5],
    );
    expect(deepFault.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "unknown",
        requestId: deepAns.body.request_id,
        result: "error",
        reason: "operation_busy",
      },
    ]);
    const deepOk = await stSetup();
    const deepOkAns = await deepOk.call(deepBody());
    expect([deepOkAns.status, deepOkAns.body.reason]).toEqual([422, "payload_too_deep"]);
    expect(deepOk.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "unknown",
        requestId: deepOkAns.body.request_id,
        result: "denied",
        reason: "payload_too_deep",
      },
    ]);
    expectBoundedBefore(
      deepOk.obs.auditAttempts.find((a) => a.values[7] === "payload_too_deep")?.scope,
      37.8,
      ["audit-insert"],
      "deep-happy",
    );

    const rateFault = await stSetup({ fault: { site: "deny-rate-audit", code: "57014" } });
    rateFault.fake.prespend(`mutating:${GRANT_ID}`);
    const rateFaultAns = await rateFault.call();
    expectBusyEnvelope(rateFaultAns);
    expect(rateFault.obs.auditAttempts).toHaveLength(2);
    expect(rateFault.obs.auditAttempts[0]!.scope!.locks).toEqual([]);
    expectBoundedBefore(rateFault.obs.auditAttempts[0]!.scope, 37.8, ["audit-insert"], "rate-deny");
    expect(rateFault.obs.auditAttempts[1]!.values[5]).toBe(
      rateFault.obs.auditAttempts[0]!.values[5],
    );
    expect(rateFaultAns.body.request_id).toBe(rateFault.obs.auditAttempts[0]!.values[5]);
    expect(rateFault.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "create",
        requestId: rateFaultAns.body.request_id,
        result: "error",
        reason: "operation_busy",
      },
    ]);
    const rateOk = await stSetup();
    rateOk.fake.prespend(`mutating:${GRANT_ID}`);
    const rateOkAns = await rateOk.call();
    expect([rateOkAns.status, rateOkAns.body.reason]).toEqual([429, "rate_limited"]);
    expect(rateOk.fake.audits).toEqual([
      {
        grantId: GRANT_ID,
        operation: "create",
        requestId: rateOkAns.body.request_id,
        result: "denied",
        reason: "rate_limited",
      },
    ]);
    expectBoundedBefore(
      rateOk.obs.auditAttempts.find((a) => a.values[7] === "rate_limited")?.scope,
      37.8,
      ["audit-insert"],
      "rate-happy",
    );

    const dbl = await stSetup({ fault: { site: "all-audits", code: "57014" } });
    const dblAns = await dbl.call(createBody, { callerAgentId: "other" });
    expectBusyEnvelope(dblAns);
    expect(dblAns.body.request_id).toBe(dbl.obs.auditAttempts[0]!.values[5]);
    expect(dbl.obs.auditAttempts[1]!.values[5]).toBe(dbl.obs.auditAttempts[0]!.values[5]);
    expect([
      dbl.fake.audits.length,
      dbl.obs.auditAttempts.length,
      dbl.fake.hits.length,
      dbl.obs.active(),
    ]).toEqual([0, 2, 1, 0]);

    const row = makeSeededEvent({ agent_grant_id: GRANT_ID });
    const readCtx = await stSetup({ seededEvent: row });
    const readEvent = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 80));
      const ts = "2099-07-01T19:00:00.000Z";
      return {
        ok: true as const,
        event: {
          event_id: row.discord_event_id!,
          name: row.title,
          starts_at: ts,
          location: row.location,
          status: "scheduled",
          observed_at: ts,
        },
      };
    });
    const readAns = await readCtx.call({ op: "read", idempotency_key: "st-rd" }, {}, { readEvent });
    expect(readAns.status).toBe(200);
    expect(readAns.body.discord).toMatchObject({ event_id: row.discord_event_id });
    expectBoundedBefore(
      readCtx.obs.scopeWithLock("agent-event-idempotency:"),
      37.8,
      ["lock"],
      "read-op",
    );
    expect(
      readCtx.obs.stmts.filter(
        (s) =>
          s.kind === "setting" &&
          /idle_in_transaction_session_timeout|transaction_timeout/.test(s.text),
      ),
    ).toEqual([]);
    expect([readCtx.fake.hits.length, readCtx.obs.active()]).toEqual([3, 0]);

    for (const [site, code] of [
      ["operation-work", "23505"],
      ["grant-lookup", "42601"],
      ["inner-count", "23505"],
      ["shield-count", "23505"],
    ] as const) {
      const ctx = await stSetup({ fault: { site, code } });
      await expect(ctx.call()).rejects.toBe(ctx.obs.error);
      expect(ctx.obs.auditAttempts).toEqual([]);
      expect(ctx.obs.active()).toBe(0);
    }

    for (const [site, gid, op, hits] of [
      ["shield-lock", null, "unknown", 0],
      ["inner-lock", GRANT_ID, "create", 1],
      ["operation-lock", GRANT_ID, "create", 3],
    ] as const) {
      for (const wait of [37.8, 81.2]) {
        const ms = Math.floor(wait);
        const ok = await stSetup({ fault: { site, code: "55P03" } });
        const ans = await ok.call(createBody, { lockWaitMs: wait });
        expectBusyEnvelope(ans);
        expect(ok.obs.auditAttempts).toHaveLength(1);
        const att = ok.obs.auditAttempts[0]!;
        expect([att.settled, att.scope!.locks.length]).toEqual([true, 0]);
        expect(att.scope!.settings).toEqual(
          expect.arrayContaining([
            `SET LOCAL lock_timeout = '${ms}ms'`,
            `SET LOCAL statement_timeout = '${ms}ms'`,
          ]),
        );
        expect(att.values[2]).toBeNull();
        expect(att.values[3]).toBe(site === "shield-lock" ? null : createBody.idempotency_key);
        expect(att.values[4]).toEqual(
          site === "shield-lock" ? null : expect.stringMatching(/^[a-f0-9]{64}$/),
        );
        expect(ok.fake.audits).toEqual([
          {
            grantId: gid,
            operation: op,
            requestId: ans.body.request_id,
            result: "error",
            reason: "operation_busy",
          },
        ]);
        expect([
          ok.fake.hits.length,
          ok.obs.count("event-insert"),
          ok.obs.count("idem-insert"),
          ok.obs.active(),
        ]).toEqual([hits, 0, 0, 0]);
      }
      for (const code of ["55P03", "57014"]) {
        const to = await stSetup({
          fault: { site, code: "55P03" },
          auditFault: Object.assign(new Error("private synthetic"), { code }),
        });
        const toAns = await to.call();
        expectBusyEnvelope(toAns);
        expect(to.obs.auditAttempts).toHaveLength(1);
        expect(toAns.body.request_id).toBe(to.obs.auditAttempts[0]!.values[5]);
        expect([
          to.fake.audits.length,
          to.fake.hits.length,
          to.obs.count("event-insert"),
          to.obs.count("idem-insert"),
          to.obs.active(),
        ]).toEqual([0, hits, 0, 0, 0]);
      }
      const boom = Object.assign(new Error("invariant"), { code: "23505" });
      const errCtx = await stSetup({ fault: { site, code: "55P03" }, auditFault: boom });
      await expect(errCtx.call()).rejects.toBe(boom);
      expect([
        errCtx.obs.auditAttempts.length,
        errCtx.obs.count("event-insert"),
        errCtx.obs.count("idem-insert"),
        errCtx.obs.active(),
      ]).toEqual([1, 0, 0, 0]);
    }

    const unk = await stSetup();
    const uStr = await unk.call({
      op: "read",
      idempotency_key: "unk-str",
      event_key: "Z".repeat(25),
    });
    const uNum = await unk.call({ op: "read", idempotency_key: "unk-num", event_key: 123 });
    expect([uStr.status, uStr.body.reason, uNum.status, uNum.body.reason]).toEqual([
      404,
      "event_not_found",
      404,
      "event_not_found",
    ]);
    expect(unk.obs.auditRows.map((r) => r.event_key)).toEqual(["Z".repeat(25), null]);

    const dis = await handleAgentEvents(
      new Request("https://example.test/api/agent-events", { method: "POST" }),
      {} as Env,
      "req-dis",
      () => {},
    );
    expect([dis.status, ((await dis.json()) as { reason: string }).reason]).toEqual([
      404,
      "ingress_disabled",
    ]);
    const waitUntil = vi.fn();
    const unav = await handleAgentEvents(
      new Request("https://example.test/api/agent-events", { method: "POST" }),
      { AGENT_EVENTS_ENABLED: "true" } as Env,
      "req-unav",
      waitUntil,
    );
    const unavBody = (await unav.json()) as { reason: string; message: string };
    expect([unav.status, unavBody.reason, unavBody.message, waitUntil.mock.calls.length]).toEqual([
      503,
      "ingress_unavailable",
      "The agent event store is not configured.",
      0,
    ]);
  });
});
