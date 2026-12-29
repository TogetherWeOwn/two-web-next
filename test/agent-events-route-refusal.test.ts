// route-inventory: POST /api/agent-events
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { handleAgentEvents, ingressConfig } from "../src/agent-events/route";
import { DEFAULT_CONFIG, digest } from "../src/agent-events/service";
import { SHIELD_REFUSAL_AUDIT_RATE } from "../src/agent-events/shield";
import { BODY_LIMIT_BYTES } from "../src/body-limit";
import { sha256Hex } from "../src/bot/signer";
import type { Env } from "../src/env";
import {
  BASE_FIELDS,
  executionCtx,
  liveGrant,
  noFetch,
  observeFakeDb,
  type ObserveOpts,
  outageSql,
  REFUSAL_KEYS,
  silenceConsole,
  ULID_RE,
} from "./helpers/agent-events-harness";
import { makeFakeAgentDb } from "./helpers/fake-agent-ingress-db";
import { fetchApp, requestApp } from "./helpers/fetch-app";
import {
  agentCaller as CALLER,
  agentCreate,
  agentCredential as CRED,
} from "./helpers/machine-requests";

const pgState = vi.hoisted(() => ({ connects: 0, ends: 0, queries: [] as string[], hits: 0 }));
vi.mock("postgres", () => ({
  default: () => {
    pgState.connects++;
    const sql = (async (s: TemplateStringsArray) => {
      const q = s.join("?");
      pgState.queries.push(q);
      if (q.includes("SELECT count(*)")) return [{ n: pgState.hits, wait: 31 }];
      if (q.includes("INSERT INTO agent_event_hits")) pgState.hits++;
      return [];
    }) as unknown as Record<string, unknown>;
    sql.begin = async (fn: (tx: unknown) => unknown) => fn(sql);
    sql.unsafe = async () => [];
    sql.end = async () => {
      pgState.ends++;
    };
    return sql;
  },
}));

const CAP = BODY_LIMIT_BYTES.agent;
const [RAY, OTHER_RAY] = ["0123456789abcdef-LHR", "fedcba9876543210-LHR"];
const AUTH = { authorization: `Bearer ${CRED}` };
const ERR_413 = {
  reason: "payload_too_large",
  message: "Reduce the size of your request and try again.",
};
const baseEnv = { APP_URL: "https://next.example.test" } as unknown as Env;
const enabledEnv = {
  ...baseEnv,
  AGENT_EVENTS_ENABLED: "true",
  AGENT_EVENTS_CALLER_AGENT_ID: CALLER,
} as unknown as Env;
const hdEnv = {
  ...enabledEnv,
  AGENT_DB: { connectionString: "postgres://fixture.invalid/never" },
} as unknown as Env;
const mk = (k: string, rest: Record<string, unknown> = {}) => ({
  op: "create",
  idempotency_key: k,
  ...rest,
});

beforeEach(() => Object.assign(pgState, { connects: 0, ends: 0, queries: [], hits: 0 }));
afterEach(() => {
  __resetAlertRateLimitForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function makeGrantedEnv(
  grantPatch: Parameters<typeof liveGrant>[0] = {},
  envPatch: Record<string, unknown> = {},
  obsOpts: ObserveOpts = {},
) {
  const fake = makeFakeAgentDb();
  const grant = liveGrant({ id: "grant-route-1", agent_id: CALLER, ...grantPatch });
  await fake.addGrant(CRED, grant);
  const obs = observeFakeDb(fake, obsOpts);
  return {
    fake,
    grant,
    obs,
    env: { ...enabledEnv, ...envPatch, AGENT_EVENT_SQL: obs.sql } as unknown as Env,
  };
}

async function post(env: Env, body: unknown, headers: Record<string, string> = {}) {
  const res = await requestApp(
    "/api/agent-events",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
    executionCtx,
  );
  return { res, body: (await res.json()) as Record<string, unknown> };
}

const overCapReq = (headers: Record<string, string>, adv: boolean) =>
  new Request("https://next.example.test/api/agent-events", {
    method: "POST",
    body: new ReadableStream(
      { pull: (c) => c.enqueue(new Uint8Array(1024)) },
      { highWaterMark: 0 },
    ),
    duplex: "half",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "cf-connecting-ip": "192.0.2.1",
      ...headers,
      ...(adv ? { "content-length": String(CAP + 1) } : {}),
    },
  } as RequestInit);

describe("agent-events route refusal (DB-free kill)", () => {
  it("refuses disabled/unconfigured routes, forwards valid bearers, and parses ingressConfig", async () => {
    silenceConsole();
    noFetch();
    expect((await post(baseEnv, "{}")).body.reason).toBe("ingress_disabled");
    const noStore = await post(enabledEnv, "{}");
    expect([noStore.res.status, noStore.body.reason, noStore.body.message]).toEqual([
      503,
      "ingress_unavailable",
      "The agent event store is not configured.",
    ]);
    const { env } = await makeGrantedEnv();
    const forb = await post(env, { op: "delete", idempotency_key: "route-g3-001" }, AUTH);
    expect([forb.res.status, forb.body.reason]).toEqual([403, "forbidden_action"]);
    expect((await post(env, agentCreate, AUTH)).res.status).toBe(201);

    expect(
      ingressConfig({ AGENT_EVENTS_ENABLED: "1", AGENT_EVENTS_ROUTE_PER_MINUTE: "12" } as Env),
    ).toMatchObject({ enabled: true, routePerMinute: 12 });
    expect(
      ingressConfig({
        AGENT_EVENTS_ENABLED: "true",
        AGENT_EVENTS_ROUTE_PER_MINUTE: "0",
        AGENT_EVENTS_GUILD_ID: "g-stage",
        AGENT_EVENTS_PRODUCTION_GUILD_ID: "g-prod",
      } as Env),
    ).toMatchObject({
      enabled: true,
      routePerMinute: DEFAULT_CONFIG.routePerMinute,
      stagingGuildId: "g-stage",
      productionGuildId: "g-prod",
    });
    for (const bad of ["  ", Symbol("bad") as unknown as string])
      expect(ingressConfig({ AGENT_EVENTS_ROUTE_PER_MINUTE: bad } as Env).routePerMinute).toBe(
        DEFAULT_CONFIG.routePerMinute,
      );
  });
});

describe("pre-service request_id, body cap before admission, shield IP priority, and hostile route envelopes", () => {
  it("echoes cf-ray across pre-service and outage refusals without leaking diagnostics or credentials", async () => {
    silenceConsole();
    noFetch();
    const fake = makeFakeAgentDb();
    await fake.addGrant(CRED, liveGrant({ id: "grant-outage" }));
    const auth = { ...AUTH, "cf-ray": RAY };
    const cases: [Env, number, string, string, boolean][] = [
      [
        baseEnv,
        404,
        "ingress_disabled",
        "The agent event ingress is not enabled in this environment.",
        false,
      ],
      [enabledEnv, 503, "ingress_unavailable", "The agent event store is not configured.", false],
      [
        { ...enabledEnv, AGENT_EVENT_SQL: outageSql() } as unknown as Env,
        503,
        "ingress_unavailable",
        "The agent event store is temporarily unavailable. Try again shortly.",
        true,
      ],
      [
        { ...enabledEnv, AGENT_EVENT_SQL: outageSql(fake.sql) } as unknown as Env,
        503,
        "ingress_unavailable",
        "The agent event store is temporarily unavailable. Try again shortly.",
        true,
      ],
    ];
    for (const [env, status, reason, message, isOutage] of cases) {
      const { res, body } = await post(env, mk("ps-1"), auth);
      expect([res.status, res.headers.get("x-request-id")]).toEqual([status, RAY]);
      expect(Object.keys(body).sort()).toEqual(REFUSAL_KEYS);
      expect(body).toMatchObject({ reason, message, request_id: RAY });
      expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|store down/);
      expect(JSON.stringify(body)).not.toContain(CRED);
      if (isOutage)
        expect([res.headers.get("cache-control"), res.headers.get("vary")]).toEqual([
          "no-store, private",
          "Accept",
        ]);
    }
    __resetAlertRateLimitForTests();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    errSpy.mockClear();
    const directRes = await handleAgentEvents(
      new Request("https://next.example.test/api/agent-events", {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify(mk("ps-direct")),
      }),
      { ...enabledEnv, AGENT_EVENT_SQL: outageSql() } as unknown as Env,
      RAY,
      vi.fn(),
    );
    expect(directRes.status).toBe(503);
    const alertLog = errSpy.mock.calls
      .flat()
      .find((x) => typeof x === "string" && x.includes('"error.alert"'));
    expect(alertLog ? JSON.parse(alertLog as string) : null).toMatchObject({
      event: "error.alert",
      route: "/api/agent-events",
      request_id: RAY,
    });

    const { env: admittedEnv } = await makeGrantedEnv();
    const admitted = await post(admittedEnv, { op: "delete", idempotency_key: "ps-2" }, auth);
    expect([
      admitted.res.status,
      admitted.body.reason,
      admitted.res.headers.get("x-request-id"),
      typeof admitted.body.request_id,
    ]).toEqual([403, "forbidden_action", RAY, "string"]);
    expect((await post(baseEnv, "{}", { "cf-ray": OTHER_RAY })).body.request_id).toBe(OTHER_RAY);
    const fg = await post(baseEnv, "{}", { "cf-ray": "bad-ray", "x-request-id": "forged-id" });
    expect(fg.res.status).toBe(404);
    const gen = fg.res.headers.get("x-request-id")!;
    expect(gen).toMatch(ULID_RE);
    expect(fg.body.request_id).toBe(gen);
    expect(JSON.stringify(fg.body)).not.toMatch(/forged-id|bad-ray/);
  });

  it("refuses over-cap advertised/chunked/spent-shield bodies with 413 and zero SQL/client opens; under-cap controls admit", async () => {
    silenceConsole();
    noFetch();
    for (const cred of ["cred-unknown", CRED]) {
      for (const adv of [true, false]) {
        const { fake, obs, env } = await makeGrantedEnv();
        for (const [targetEnv, isHd] of [
          [env, false],
          [hdEnv, true],
        ] as [Env, boolean][]) {
          const req = overCapReq({ authorization: `Bearer ${cred}` }, adv);
          const res = await fetchApp(req, targetEnv, executionCtx);
          expect(res.status).toBe(413);
          expect(await res.json()).toMatchObject(ERR_413);
          if (!isHd)
            expect([
              obs.stmts.length,
              obs.scopes.length,
              fake.hits.length,
              fake.audits.length,
            ]).toEqual([0, 0, 0, 0]);
          else
            expect([pgState.connects, pgState.queries.length, pgState.hits, pgState.ends]).toEqual([
              0, 0, 0, 0,
            ]);
          await req.body?.cancel();
        }
      }
    }
    const { fake, grant, obs, env } = await makeGrantedEnv();
    const anonOver = await post(env, "x".repeat(CAP + 1));
    expect(anonOver.res.status).toBe(413);
    expect(anonOver.body).toMatchObject(ERR_413);
    expect([obs.stmts.length, obs.scopes.length, fake.hits.length, fake.audits.length]).toEqual([
      0, 0, 0, 0,
    ]);
    fake.prespend(`shield:${await sha256Hex(CRED)}`);
    const n0 = fake.hits.length;
    const sp = await post(env, "x".repeat(CAP + 1), AUTH);
    expect(sp.body).toMatchObject(ERR_413);
    expect([sp.res.status, obs.stmts.length, fake.hits.length, fake.audits.length]).toEqual([
      413,
      0,
      n0,
      0,
    ]);
    const sh429 = await post(env, mk("s429", { fields: BASE_FIELDS }), AUTH);
    expect([sh429.res.status, sh429.body.reason]).toEqual([429, "rate_limited"]);
    expect(obs.stmts.length).toBeGreaterThan(0);

    const fresh = await makeGrantedEnv();
    const unk = await post(fresh.env, mk("cap-u", { fields: BASE_FIELDS }), {
      authorization: "Bearer cred-unknown",
    });
    expect([unk.res.status, unk.body.reason]).toEqual([401, "unauthenticated"]);
    expect(fresh.fake.hits.length).toBeGreaterThan(0);
    const wcEnv = await makeGrantedEnv({ agent_id: "some-other-agent" });
    const wc = await post(wcEnv.env, mk("cap-wc", { fields: BASE_FIELDS }), AUTH);
    expect([wc.res.status, wc.body.reason]).toEqual([403, "wrong_caller"]);
    expect(wcEnv.obs.stmts.length).toBeGreaterThan(0);
    const fb = await post(fresh.env, { op: "delete", idempotency_key: "cap-forb" }, AUTH);
    expect([fb.res.status, fb.body.reason]).toEqual([403, "forbidden_action"]);
    expect(fresh.fake.audits.length).toBeGreaterThan(0);
    const exactEnv = await makeGrantedEnv();
    const exactRes = await post(exactEnv.env, `${" ".repeat(CAP - 2)}{}`, AUTH);
    expect([exactRes.res.status, exactRes.body.reason]).toEqual([422, "validation_failed"]);
    expect(exactEnv.obs.stmts.length).toBeGreaterThan(0);
    expect(exactEnv.fake.hits.length).toBeGreaterThan(0);
    const repBody = mk("cap-rep", { fields: BASE_FIELDS });
    fresh.fake.seedReplay(grant.id, "cap-rep", {
      payload_digest: await digest(repBody),
      status: 201,
      body: JSON.stringify({ event_key: "AAAAAAAAAAAAAAAAAAAAAAAAAA", status: "draft" }),
      event_key: "AAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    const repRes = await post(fresh.env, repBody, AUTH);
    expect([repRes.res.status, repRes.body.replayed]).toEqual([201, true]);
    fresh.fake.prespend(`mutating:${grant.id}`);
    fresh.fake.prespend("service-mutating");
    const i429 = await post(fresh.env, mk("cap-i429", { fields: BASE_FIELDS }), AUTH);
    expect([i429.res.status, i429.body.reason]).toEqual([429, "rate_limited"]);
    expect((await post(hdEnv, "{}")).res.status).not.toBe(413);
    expect(pgState.connects).toBeGreaterThan(0);
    expect(pgState.queries.length).toBeGreaterThan(0);
  });

  it("resolves IP priority, enforces unsampled shield 429s, and blocks hostile control/guild envelopes at the route", async () => {
    vi.spyOn(Math, "random").mockReturnValue(SHIELD_REFUSAL_AUDIT_RATE);
    silenceConsole();
    noFetch();
    const ipEnv = await makeGrantedEnv({}, { AGENT_EVENTS_ROUTE_PER_MINUTE: "2" });
    const ipPost = (k: string, h: Record<string, string> = {}) => post(ipEnv.env, mk(k), h);
    expect(
      (
        await ipPost("ip1", {
          "cf-connecting-ip": "198.51.100.9",
          "x-forwarded-for": "2001:db8:1:3::1",
        })
      ).res.status,
    ).toBe(401);
    expect(ipEnv.fake.hits.at(-1)?.bucket).toBe("shield:ip:198.51.100.9");
    expect(
      (await ipPost("ip2", { "x-forwarded-for": "2001:db8:1:3::1, 192.0.2.1" })).res.status,
    ).toBe(401);
    expect(
      (await ipPost("ip3", { "x-forwarded-for": "2001:db8:1:3::2, 192.0.2.2" })).res.status,
    ).toBe(401);
    const lim = await ipPost("ip4", { "x-forwarded-for": "2001:db8:1:3::3, 192.0.2.3" });
    const lim2 = await ipPost("ip4b", { "x-forwarded-for": "2001:db8:1:3::4" });
    expect([lim.res.status, lim.body.reason, lim2.res.status, lim2.body.reason]).toEqual([
      429,
      "rate_limited",
      429,
      "rate_limited",
    ]);
    expect(lim.res.headers.get("Retry-After")).toBe(String(lim.body.retry_after));
    expect(lim.body.request_id).toMatch(ULID_RE);
    expect(lim2.body.request_id).not.toBe(lim.body.request_id);
    expect(ipEnv.fake.hits.slice(1).map((h) => h.bucket)).toEqual([
      "shield:ip:2001:db8:1:3::/64",
      "shield:ip:2001:db8:1:3::/64",
    ]);
    expect(ipEnv.obs.auditRows.filter((r) => r.reason_code === "rate_limited")).toHaveLength(0);
    expect((await ipPost("ip5")).res.status).toBe(401);
    expect(ipEnv.fake.hits.at(-1)?.bucket).toBe("shield:ip:unknown");

    const hEnv = await makeGrantedEnv(
      { guild_id: "12345" },
      { AGENT_EVENTS_GUILD_ID: "12345", AGENT_EVENTS_PRODUCTION_GUILD_ID: "99999" },
      { pgTextNul: true },
    );
    for (const [b, hdrs] of [
      [mk("x\u0000y", { fields: BASE_FIELDS }), AUTH],
      [{ op: "cre\u0000ate", idempotency_key: "r-op", fields: BASE_FIELDS }, AUTH],
      [mk("x\u0000y", { fields: BASE_FIELDS }), {}],
    ] as [Record<string, unknown>, Record<string, string>][]) {
      const r = await post(hEnv.env, b, hdrs);
      expect([r.res.status, r.body.reason]).toEqual([422, "validation_failed"]);
    }
    const disCtrl = await post(baseEnv, mk("x\u0000y", { fields: BASE_FIELDS }));
    expect([disCtrl.res.status, disCtrl.body.reason]).toEqual([404, "ingress_disabled"]);
    for (const [i, badGuild] of [
      JSON.parse('{"toString":null,"valueOf":null}'),
      ["12345"],
      12345,
    ].entries()) {
      const badG = await post(
        hEnv.env,
        mk(`g-${i}`, { guild_id: badGuild, fields: BASE_FIELDS }),
        AUTH,
      );
      expect([badG.res.status, badG.body.reason]).toEqual([403, "wrong_guild"]);
      expect(typeof badG.body.request_id).toBe("string");
      expect(hEnv.fake.audits.at(-1)).toMatchObject({
        reason: "wrong_guild",
        requestId: badG.body.request_id,
      });
    }
    expect(hEnv.fake.hits.filter((h) => !h.bucket.startsWith("shield:"))).toHaveLength(0);
    expect(
      (await post(hEnv.env, mk("g-ok", { guild_id: "12345", fields: BASE_FIELDS }), AUTH)).res
        .status,
    ).toBe(201);
    const hEnv2 = await makeGrantedEnv(
      { guild_id: "12345" },
      { AGENT_EVENTS_GUILD_ID: "12345", AGENT_EVENTS_PRODUCTION_GUILD_ID: "99999" },
    );
    expect((await post(hEnv2.env, mk("g-omit", { fields: BASE_FIELDS }), AUTH)).res.status).toBe(
      201,
    );
  });
});
