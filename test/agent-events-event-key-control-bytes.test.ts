// route-inventory: POST /api/agent-events
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rateLimit } from "../src/agent-events/rate-limit";
import {
  digest,
  handleAgentEvent,
  type Answer,
  type IngressConfig,
} from "../src/agent-events/service";
import { shield } from "../src/agent-events/shield";
import { sha256Hex } from "../src/bot/signer";
import app from "./app";
import {
  agentCfg,
  barrier,
  BASE_FIELDS,
  deepBody,
  expectBusyEnvelope,
  insertGrant,
  REFUSAL_KEYS,
  resetAgentTables,
  withHeldLock,
} from "./helpers/agent-events-harness";
import {
  createMemberDataFixture,
  type MemberDataFixture,
  testDatabaseUrl,
} from "./helpers/member-data-db";
import { pruneClient, within } from "./helpers/prune-contention";

const pgHook = vi.hoisted(() => ({ schema: "", clients: [] as { end: () => Promise<void> }[] }));
vi.mock("postgres", async (importOriginal) => {
  const { default: original } = await importOriginal<{ default: typeof postgres }>();
  return {
    default: (url: string, opts: Record<string, unknown> = {}) => {
      const safe = testDatabaseUrl(url);
      const inj = pgHook.schema && !opts.connection;
      const cl = original(url, {
        ...opts,
        port: 5432,
        password: () => safe.password,
        ...(inj ? { connection: { search_path: pgHook.schema }, onnotice: () => {} } : {}),
      });
      if (inj) pgHook.clients.push(cl);
      return cl;
    },
  };
});

const CALLER = "pg-locks-fixture";
const TOKEN = "synthetic-pg-locks-credential";
const MAX_CAP = 2147483647;
const FIELDS = { ...BASE_FIELDS, timezone: "UTC", location: "Synthetic voice", capacity: 2 };
const svcCfg: IngressConfig = agentCfg({
  callerAgentId: CALLER,
  lockWaitMs: 1500,
  serviceMutatingPerMinute: 1000,
  serviceReadsPerMinute: 1000,
});
const busyCfg: IngressConfig = { ...svcCfg, lockWaitMs: 300 };
const embed = (ch: string) => `${"Z".repeat(12)}${ch}${"Z".repeat(13)}`;

describe("Postgres containment guard", () => {
  it("refuses staging/production URLs before a driver can connect", () => {
    for (const host of ["production.example.test", "staging.example.test"])
      expect(() => testDatabaseUrl(`postgres://agent_test@${host}/two_web_next`, {})).toThrow(
        "refusing before connecting",
      );
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "event-key control bytes, bounds, shield, lock-busy, cross-op idempotency, replay/grant races, and deadlines (Postgres)",
  () => {
    let fixture: MemberDataFixture;
    let sql: postgres.Sql;
    let url: string;
    let grantId: string;
    let tokenHash: string;

    beforeAll(async () => {
      url = testDatabaseUrl(process.env.DATABASE_URL!).href;
      fixture = await createMemberDataFixture(url, { max: 8 });
      sql = fixture.client;
      pgHook.schema = fixture.schemaName;
    });
    beforeEach(async () => {
      await fixture.reset();
      await resetAgentTables(sql);
      const ins = await insertGrant(sql, TOKEN, { agentId: CALLER });
      grantId = ins.id;
      tokenHash = ins.verifier;
    });
    afterEach(() => vi.restoreAllMocks());
    afterAll(async () => {
      await Promise.all(pgHook.clients.splice(0).map((c) => c.end()));
      pgHook.schema = "";
      await fixture?.dispose();
    });

    async function http(op: string, rest: Record<string, unknown> = {}): Promise<Answer> {
      const pending: Promise<unknown>[] = [];
      const env = {
        APP_URL: "https://next.example.test",
        DATABASE_URL: url,
        AGENT_EVENTS_ENABLED: "true",
        AGENT_EVENTS_CALLER_AGENT_ID: CALLER,
      };
      const ctx = {
        waitUntil: (p: Promise<unknown>) => void pending.push(p),
        passThroughOnException: () => {},
      };
      try {
        const res = await app.request(
          "/api/agent-events",
          {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ op, idempotency_key: randomUUID(), ...rest }),
          },
          env as never,
          ctx as never,
        );
        expect(res.headers.get("cache-control")).toBe("no-store");
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      } finally {
        await Promise.all(pending);
        await Promise.all(pgHook.clients.splice(0).map((c) => c.end()));
      }
    }

    const svc = (op: string, rest: Record<string, unknown> = {}, cfg = svcCfg, cred = TOKEN) =>
      handleAgentEvent(sql, cfg, { op, idempotency_key: randomUUID(), ...rest }, cred);
    const createOwned = async (cred = TOKEN) => {
      const r = await svc("create", { fields: FIELDS }, svcCfg, cred);
      expect(r.status).toBe(201);
      return r.body.event_key as string;
    };
    const innerHits = async (gId: string) =>
      (
        await sql`SELECT bucket, count(*)::int AS n FROM agent_event_hits WHERE bucket IN (${`read:${gId}`}, ${`mutating:${gId}`}, 'service-read', 'service-mutating') GROUP BY bucket ORDER BY bucket`
      ).map((r) => ({ bucket: r.bucket as string, n: r.n as number }));
    const countBucket = async (bucket: string) =>
      (await sql`SELECT count(*)::int AS n FROM agent_event_hits WHERE bucket = ${bucket}`)[0]!
        .n as number;
    async function expectAudit(
      r: Answer,
      eventKey: string | null,
      result: string,
      reason: string | null,
    ) {
      const rows =
        await sql`SELECT event_key, result, reason_code FROM agent_event_audits WHERE request_id = ${r.body.request_id as string}`;
      expect(rows).toEqual([{ event_key: eventKey, result, reason_code: reason }]);
    }
    async function waitLock(appName: string, queryRe: RegExp, blockerPid?: number) {
      for (const dl = Date.now() + 5000; Date.now() < dl; ) {
        const [r] = await sql`SELECT pid, query, pg_blocking_pids(pid) AS b FROM pg_stat_activity
          WHERE application_name = ${appName} AND state = 'active' AND wait_event_type = 'Lock'`;
        if (
          r &&
          r.b.length > 0 &&
          queryRe.test(r.query) &&
          (!blockerPid || r.b.includes(blockerPid))
        )
          return r;
        await new Promise((res) => setTimeout(res, 10));
      }
      throw new Error(`No lock wait for ${appName}`);
    }
    async function withTxLock<T>(
      client: postgres.Sql,
      lockFn: (tx: postgres.TransactionSql) => Promise<unknown>,
      run: (holderPid: number) => Promise<T>,
    ) {
      const [rdy, rel] = [barrier(), barrier()];
      let hPid = 0;
      const held = client.begin(async (tx) => {
        hPid = Number((await tx`SELECT pg_backend_pid() AS pid`)[0]!.pid);
        await lockFn(tx);
        rdy.release();
        await rel.promise;
      });
      await Promise.race([rdy.promise, held]);
      try {
        return await run(hPid);
      } finally {
        rel.release();
        await held;
      }
    }
    async function withTrigger<T>(
      table: string,
      name: string,
      body: string,
      run: () => Promise<T>,
    ) {
      await sql.unsafe(body);
      try {
        return await run();
      } finally {
        await sql.unsafe(`DROP TRIGGER ${name} ON ${table}; DROP FUNCTION ${name}()`);
      }
    }

    type Seen = { inTx: boolean; lock: string; statement: string; requestId?: unknown };
    function observePg(raw: postgres.Sql, beforeAudit?: () => Promise<void>) {
      const audits: Seen[] = [];
      const deletes: Seen[] = [];
      const errors: { kind: string; code: string }[] = [];
      function wrap(client: postgres.Sql, inTx: boolean): postgres.Sql {
        return new Proxy(client, {
          apply(target, _self, args) {
            const [strings, ...values] = args as [TemplateStringsArray, ...unknown[]];
            const text = strings.join(" ").toLowerCase();
            const kind = text.includes("insert into agent_event_audits")
              ? "audit"
              : text.includes("delete from agent_event_hits")
                ? "cleanup"
                : "other";
            if (kind === "other") return Reflect.apply(target, target, args);
            return (async () => {
              const [st] =
                await target`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`;
              (kind === "audit" ? audits : deletes).push({
                inTx,
                lock: st!.lock as string,
                statement: st!.statement as string,
                ...(kind === "audit" ? { requestId: values[5] } : {}),
              });
              if (kind === "audit") await beforeAudit?.();
              try {
                return await Reflect.apply(target, target, args);
              } catch (err) {
                errors.push({ kind, code: (err as { code: string }).code });
                throw err;
              }
            })();
          },
          get(target, key) {
            if (key === "begin")
              return (fn: (tx: postgres.Sql) => Promise<unknown>) =>
                target.begin((tx) => fn(wrap(tx as unknown as postgres.Sql, true)));
            const v = Reflect.get(target, key);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      }
      return { sql: wrap(raw, false), audits, deletes, errors };
    }

    it("control-byte event_keys answer audited 404 with null event_key and leave owned events intact", async () => {
      for (const ch of ["\n", "\r", "\t", "\u007f"]) {
        const r = await http("read", { event_key: embed(ch) });
        expect(r.status).toBe(404);
        await expectAudit(r, null, "denied", "event_not_found");
      }
      for (const ch of ["\n", "\t", "\u007f"])
        for (const k of [ch + "Z".repeat(25), "Z".repeat(25) + ch, ch])
          await expectAudit(await svc("read", { event_key: k }), null, "denied", "event_not_found");
      const ek = await createOwned();
      for (const op of ["read", "update", "publish", "cancel"] as const) {
        const ik = randomUUID();
        const bad = await svc(op, {
          idempotency_key: ik,
          version: 1,
          fields: FIELDS,
          event_key: `${ek.slice(0, 25)}\n`,
        });
        expect(bad.status).toBe(404);
        await expectAudit(bad, null, "denied", "event_not_found");
        if (op !== "cancel") {
          const ok = await svc(op, {
            idempotency_key: ik,
            version: 1,
            fields: FIELDS,
            event_key: ek,
          });
          expect([ok.status, ok.body.replayed]).toEqual([200, undefined]);
        }
      }
      expect(
        (await svc("cancel", { event_key: `${ek.slice(0, 13)}\u007f${ek.slice(14)}` })).status,
      ).toBe(404);
      expect((await sql`SELECT status FROM events WHERE event_key = ${ek}`)[0]!.status).toBe(
        "published",
      );
      await expectAudit(
        await svc("read", { event_key: "Z".repeat(26) }),
        "Z".repeat(26),
        "denied",
        "event_not_found",
      );
      expect((await svc("read")).body.event).toMatchObject({ event_key: ek });
    });

    it("lock equivalence, controls, and control-byte lock name isolation", async () => {
      const ek = await createOwned();
      await withHeldLock(sql, `agent-event:owned:${grantId}`, async () => {
        for (const [op, ch] of [
          ["update", "\n"],
          ["publish", "\t"],
          ["cancel", "\u007f"],
        ] as const) {
          const busy = await svc(
            op,
            { event_key: `${ek.slice(0, 25)}${ch}`, version: 1, fields: FIELDS },
            busyCfg,
          );
          expect(busy.status).toBe(503);
          await expectAudit(busy, null, "error", "operation_busy");
        }
        expect((await svc("publish", {}, busyCfg)).status).toBe(503);
        const clean = await svc("publish", { event_key: "Z".repeat(26) }, busyCfg);
        expect(clean.status).toBe(404);
        await expectAudit(clean, "Z".repeat(26), "denied", "event_not_found");
        expect((await svc("read", { event_key: ek }, busyCfg)).status).toBe(200);
      });
      const mutated = `${ek.slice(0, 25)}\n`;
      expect((await svc("cancel", { event_key: mutated }, busyCfg)).status).toBe(404);
      await withHeldLock(sql, `agent-event:${mutated}`, async () => {
        expect((await svc("cancel", { event_key: mutated }, busyCfg)).status).toBe(404);
      });
      expect((await sql`SELECT status FROM events WHERE event_key = ${ek}`)[0]!.status).toBe(
        "draft",
      );
    }, 15_000);

    it("mounted route enforces capacity/key bounds and Postgres outer shield bursts, oracles, deep bodies, and prune", async () => {
      for (const cap of [MAX_CAP + 1, Number.MAX_SAFE_INTEGER, 1e20]) {
        const over = await http("create", {
          idempotency_key: "cap-r",
          fields: { ...FIELDS, capacity: cap },
        });
        expect(over.status).toBe(422);
        await expectAudit(over, null, "denied", "validation_failed");
      }
      const created = await http("create", {
        idempotency_key: "cap-r",
        fields: { ...FIELDS, capacity: MAX_CAP },
      });
      expect([created.status, created.body.replayed]).toEqual([201, undefined]);
      const ek = created.body.event_key as string;
      expect((await sql`SELECT capacity FROM events WHERE event_key = ${ek}`)[0]!.capacity).toBe(
        MAX_CAP,
      );
      expect(
        (
          await http("update", {
            idempotency_key: "cap-u-bad",
            event_key: ek,
            version: 1,
            fields: { ...FIELDS, capacity: MAX_CAP + 1 },
          })
        ).status,
      ).toBe(422);
      const capUpd = await http("update", {
        idempotency_key: "cap-u-bad",
        event_key: ek,
        version: 1,
        fields: { ...FIELDS, capacity: null },
      });
      expect(capUpd.body).toMatchObject({ event_key: ek, status: "draft", agent_version: 2 });
      expect((await sql`SELECT capacity FROM events WHERE event_key = ${ek}`)[0]!.capacity).toBe(
        null,
      );

      for (const [k, ak] of [
        ["Z".repeat(25), "Z".repeat(25)],
        ["Z".repeat(26), "Z".repeat(26)],
        ["Z".repeat(27), null],
        ["Z".repeat(4096), null],
        [`${ek}Z`, null],
        ["Z\u0000", null],
        ["Z\ud800", null],
        ["", null],
        [123, null],
      ] as [unknown, string | null][])
        await expectAudit(await http("read", { event_key: k }), ak, "denied", "event_not_found");
      for (const fb of [undefined, null])
        expect(
          (await http("read", fb === undefined ? {} : { event_key: fb })).body.event,
        ).toMatchObject({ event_key: ek });
      const other = await insertGrant(sql, "other-bounds", { agentId: CALLER });
      await sql`UPDATE events SET agent_grant_id = ${other.id} WHERE event_key = ${ek}`;
      await expectAudit(await http("cancel", { event_key: ek }), ek, "denied", "foreign_event");

      const sh = (b: unknown, tok: string | null, rpm: number, ip = "127.0.0.1") =>
        handleAgentEvent(sql, { ...svcCfg, routePerMinute: rpm }, b, tok, ip);
      const shOp = (op: string, extra = {}) => ({ op, idempotency_key: randomUUID(), ...extra });
      const [tokA, tokB] = [`sh-a-${randomUUID()}`, `sh-b-${randomUUID()}`];
      await insertGrant(sql, tokA, { agentId: CALLER });
      await insertGrant(sql, tokB, { agentId: CALLER });
      const bEk = (await sh(shOp("create", { fields: FIELDS }), tokA, 8)).body.event_key as string;
      expect(
        (await sh(shOp("update", { event_key: bEk, version: 1, fields: FIELDS }), tokA, 8)).status,
      ).toBe(200);
      for (let i = 0; i < 3; i++)
        expect((await sh(shOp("create", { fields: FIELDS }), tokA, 8)).status).toBe(409);
      for (let i = 0; i < 3; i++) await sh(shOp("publish", { event_key: bEk }), tokA, 8);
      const ninth = await sh(shOp("create", { fields: FIELDS }), tokA, 8);
      expect([ninth.status, ninth.body.reason, ninth.headers?.["Retry-After"]]).toEqual([
        429,
        "rate_limited",
        String(ninth.body.retry_after),
      ]);

      expect((await sh(shOp("create", { fields: FIELDS }), tokB, 2)).status).toBe(201);
      expect((await sh(shOp("read"), tokB, 2)).status).toBe(200);
      expect((await sh(deepBody(), tokB, 2, "127.0.0.20")).status).toBe(429);
      expect((await sh(shOp("read", { event_key: bEk }), tokA, 60)).status).toBe(200);

      const [near, far] = [
        await sh(shOp("create", { fields: FIELDS }), "sh-near", 3),
        await sh(shOp("create", { fields: FIELDS }), "sh-far", 3),
      ];
      expect([near.status, far.status, near.body.message === far.body.message]).toEqual([
        401,
        401,
        true,
      ]);
      expect(Object.keys(near.body).sort()).toEqual(REFUSAL_KEYS);
      for (const st of [401, 401, 429])
        expect((await sh(shOp("create"), "sh-near", 3)).status).toBe(st);
      expect((await sh(shOp("create"), "sh-far", 3)).status).toBe(401);
      expect(
        (
          await sql`SELECT count(*)::int AS n FROM agent_event_audits WHERE reason_code = 'unauthenticated'`
        )[0]!.n,
      ).toBe(0);
      const deepOk = await sh(deepBody(), tokB, 60, "127.0.0.32");
      expect([deepOk.status, deepOk.body.reason, deepOk.body.message]).toEqual([
        422,
        "payload_too_deep",
        "The request body nests deeper than 100 levels.",
      ]);

      await sql`INSERT INTO agent_event_hits (bucket, at) VALUES ('shield:stale', now() - interval '10 minutes')`;
      expect((await sh(shOp("create"), null, 60, "127.0.0.22")).status).toBe(401);
      expect(
        (
          await sql`SELECT count(*)::int AS n FROM agent_event_hits WHERE at < now() - interval '5 minutes'`
        )[0]!.n,
      ).toBe(0);
    });

    it("admits a fresh credential while an unrelated stale row is locked", async () => {
      const [stale] =
        await sql`INSERT INTO agent_event_hits (bucket, at) VALUES ('shield:locked', now() - interval '10 minutes') RETURNING id`;
      const holder = pruneClient(fixture.schemaName, "sh_stale_h");
      try {
        await holder.unsafe("BEGIN");
        await holder`SELECT id FROM agent_event_hits WHERE id = ${stale!.id} FOR UPDATE`;
        const start = Date.now();
        const r = await handleAgentEvent(
          sql,
          { ...svcCfg, routePerMinute: 60, lockWaitMs: 50 },
          { op: "create", idempotency_key: randomUUID() },
          null,
          "127.0.0.34",
        );
        expect([r.status, r.body.reason]).toEqual([401, "unauthenticated"]);
        expect(Date.now() - start).toBeLessThan(4000);
      } finally {
        await holder.unsafe("ROLLBACK").catch(() => {});
        await holder.end();
      }
    });

    it("bounds the shield lock wait under contention", async () => {
      const [before] =
        await sql`SELECT count(*)::int AS n FROM agent_event_audits WHERE reason_code = 'operation_busy'`;
      const cTok = `sh-c-${randomUUID()}`;
      const holder = pruneClient(fixture.schemaName, "sh_cont_h");
      try {
        await holder.unsafe("BEGIN");
        await holder`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-hits:shield:${await sha256Hex(cTok)}`}, 0))`;
        const start = Date.now();
        const r = await handleAgentEvent(
          sql,
          { ...svcCfg, routePerMinute: 60, lockWaitMs: 50 },
          { op: "create", idempotency_key: randomUUID() },
          cTok,
        );
        expect([r.status, r.body.reason]).toEqual([503, "operation_busy"]);
        expect(Date.now() - start).toBeLessThan(4000);
        const [after] =
          await sql`SELECT count(*)::int AS n FROM agent_event_audits WHERE reason_code = 'operation_busy'`;
        expect(Number(after!.n) - Number(before!.n)).toBe(1);
      } finally {
        await holder.unsafe("ROLLBACK").catch(() => {});
        await holder.end();
      }
    });

    it("inner-lock busy across all 4 buckets (8s pg_stat_activity poll) and cross-op idempotency", async () => {
      const ek = await createOwned();
      expect((await svc("read", { event_key: ek })).status).toBe(200);
      expect(await innerHits(grantId)).toEqual([
        { bucket: `mutating:${grantId}`, n: 1 },
        { bucket: `read:${grantId}`, n: 1 },
        { bucket: "service-mutating", n: 1 },
        { bucket: "service-read", n: 1 },
      ]);
      const lim = await svc(
        "read",
        { event_key: ek },
        { ...svcCfg, readsPerMinute: 1, lockWaitMs: 50 },
      );
      expect([lim.status, lim.body.reason, lim.headers?.["Retry-After"]]).toEqual([
        429,
        "rate_limited",
        String(lim.body.retry_after),
      ]);

      for (const [bKind, op, okSt] of [
        ["service-read", "read", 200],
        ["service-mutating", "create", 201],
        ["read", "read", 200],
        ["mutating", "create", 201],
      ] as const) {
        const cred = op === "create" ? `ilb-${randomUUID()}` : TOKEN;
        const gId =
          op === "create" ? (await insertGrant(sql, cred, { agentId: CALLER })).id : grantId;
        const bucket = bKind.startsWith("service-") ? bKind : `${bKind}:${gId}`;
        const [holder, measured] = [
          pruneClient(fixture.schemaName, "ilb_h"),
          pruneClient(fixture.schemaName, `ilb_${bKind}`),
        ];
        let holderDone: Promise<unknown> | null = null;
        try {
          await holder.unsafe("BEGIN");
          await holder`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-hits:${bucket}`}, 0))`;
          const hPid = Number((await holder`SELECT pg_backend_pid() AS pid`)[0]!.pid);
          const mPid = Number((await measured`SELECT pg_backend_pid() AS pid`)[0]!.pid);
          const hitsBefore = await innerHits(gId);
          const ik = randomUUID();
          const body =
            op === "read"
              ? { op, idempotency_key: ik, event_key: ek }
              : { op, idempotency_key: ik, fields: FIELDS };
          let settled = false;
          const pend = handleAgentEvent(measured, { ...svcCfg, lockWaitMs: 50 }, body, cred);
          void pend.then(
            () => (settled = true),
            () => (settled = true),
          );
          let blocked = false;
          for (const dl = Date.now() + 8000; Date.now() < dl && !settled; ) {
            if (
              (
                await sql`SELECT 1 FROM pg_stat_activity WHERE pid = ${mPid} AND wait_event_type = 'Lock' AND ${hPid} = ANY(pg_blocking_pids(pid))`
              ).length > 0
            ) {
              blocked = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 5));
          }
          await new Promise((r) => setTimeout(r, 0));
          if (!blocked && !settled)
            throw new Error(`inner-lock-busy stall: no block within 8s for ${bKind}`);
          if (blocked)
            holderDone = holder
              .unsafe("SELECT pg_sleep(1)")
              .finally(() => holder.unsafe("ROLLBACK").catch(() => {}));
          const busy = await pend;
          if (!blocked && busy.status !== 503)
            throw new Error(
              `inner-lock-busy stall: admitted ${busy.status} without block for ${bKind}`,
            );
          expectBusyEnvelope(busy);
          expect(
            await sql`SELECT result, reason_code, request_id, operation FROM agent_event_audits WHERE idempotency_key = ${ik}`,
          ).toEqual([
            {
              result: "error",
              reason_code: "operation_busy",
              request_id: busy.body.request_id,
              operation: op,
            },
          ]);
          expect(await innerHits(gId)).toEqual(hitsBefore);
          expect(
            await sql`SELECT key FROM agent_event_idempotency_keys WHERE grant_id = ${gId} AND key = ${ik}`,
          ).toHaveLength(0);
          expect(JSON.stringify(await sql`SELECT * FROM agent_event_audits`)).not.toContain(cred);
        } finally {
          if (holderDone) await holderDone;
          else await holder.unsafe("ROLLBACK").catch(() => {});
          await Promise.all([holder.end(), measured.end()]);
        }
        expect(
          (
            await svc(
              op,
              op === "read" ? { event_key: ek } : { fields: FIELDS },
              { ...svcCfg, lockWaitMs: 50 },
              cred,
            )
          ).status,
        ).toBe(okSt);
      }

      const clients: postgres.Sql[] = [];
      const mk = (r: string) => {
        const name = `${fixture.schemaName}_${r}`;
        const c = pruneClient(fixture.schemaName, name);
        clients.push(c);
        return { c, name };
      };
      try {
        const longCfg = { ...svcCfg, lockWaitMs: 10000 };
        for (const explicit of [true, false]) {
          const ik = `xop-${explicit}`;
          const [h, w, rd] = [mk(`h${explicit}`), mk(`w${explicit}`), mk(`r${explicit}`)];
          let uP!: Promise<Answer>;
          let rP!: Promise<Answer>;
          await withTxLock(
            h.c,
            (tx) => tx`SELECT event_key FROM events WHERE event_key = ${ek} FOR UPDATE`,
            async (hPid) => {
              const [vRow] = await sql`SELECT agent_version FROM events WHERE event_key = ${ek}`;
              uP = handleAgentEvent(
                w.c,
                longCfg,
                {
                  op: "update",
                  idempotency_key: ik,
                  event_key: ek,
                  version: vRow!.agent_version,
                  fields: { ...FIELDS, title: `U${explicit}` },
                },
                TOKEN,
              );
              const uW = await waitLock(w.name, /SELECT \* FROM events .*FOR UPDATE/, hPid);
              rP = handleAgentEvent(
                rd.c,
                longCfg,
                { op: "read", idempotency_key: ik, ...(explicit ? { event_key: ek } : {}) },
                TOKEN,
              );
              await waitLock(
                rd.name,
                /SELECT \* FROM events .*FOR UPDATE|pg_advisory_xact_lock/,
                uW.pid,
              );
            },
          );
          expect((await uP).status).toBe(200);
          expect((await rP).body.reason).toBe("idempotency_conflict");
          const recs =
            await sql`SELECT operation, result, reason_code, request_id FROM agent_event_audits WHERE grant_id = ${grantId} AND idempotency_key = ${ik} ORDER BY id`;
          expect(recs).toMatchObject([
            { operation: "update", result: "ok", reason_code: null },
            { operation: "read", result: "conflict", reason_code: "idempotency_conflict" },
          ]);
          expect(new Set(recs.map((r) => r.request_id)).size).toBe(2);
        }

        const [dh, dw1, dw2] = [mk("dh"), mk("dw1"), mk("dw2")];
        let dup1!: Promise<Answer>;
        let dup2!: Promise<Answer>;
        await withTxLock(
          dh.c,
          (tx) => tx`SELECT event_key FROM events WHERE event_key = ${ek} FOR UPDATE`,
          async () => {
            const dupReq = {
              op: "update",
              idempotency_key: "xop-dup",
              event_key: ek,
              version: 3,
              fields: FIELDS,
            };
            dup1 = handleAgentEvent(dw1.c, longCfg, dupReq, TOKEN);
            const own = await waitLock(dw1.name, /SELECT \* FROM events .*FOR UPDATE/);
            dup2 = handleAgentEvent(dw2.c, longCfg, dupReq, TOKEN);
            await waitLock(dw2.name, /pg_advisory_xact_lock/, own.pid);
          },
        );
        expect((await dup1).body.agent_version).toBe(4);
        expect((await dup2).body).toMatchObject({ replayed: true, agent_version: 4 });

        for (const lockKind of ["key", "row"] as const) {
          const ik = `xop-to-${lockKind}`;
          const [lh, lw] = [mk(`lh-${lockKind}`), mk(`lw-${lockKind}`)];
          const req = {
            op: "update",
            idempotency_key: ik,
            event_key: ek,
            version: 4,
            fields: FIELDS,
          };
          await withTxLock(
            lh.c,
            (tx) =>
              lockKind === "key"
                ? tx`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-idempotency:${grantId}:${ik}`}, 0))`
                : tx`SELECT event_key FROM events WHERE event_key = ${ek} FOR UPDATE`,
            async () => {
              const p = handleAgentEvent(lw.c, { ...svcCfg, lockWaitMs: 200 }, req, TOKEN);
              await waitLock(
                lw.name,
                lockKind === "key" ? /pg_advisory_xact_lock/ : /SELECT \* FROM events .*FOR UPDATE/,
              );
              expect((await p).body.reason).toBe("operation_busy");
            },
          );
          expect((await handleAgentEvent(lw.c, longCfg, req, TOKEN)).status).toBe(200);
          await sql`UPDATE events SET agent_version = 4 WHERE event_key = ${ek}`;
        }

        const oTok = `xg-${randomUUID()}`;
        await insertGrant(sql, oTok, { agentId: CALLER });
        await createOwned(oTok);
        await withHeldLock(sql, `agent-event-idempotency:${grantId}:xg-k`, async () => {
          expect(
            (
              await svc(
                "update",
                { idempotency_key: "xg-k", event_key: ek, version: 4, fields: FIELDS },
                { ...svcCfg, lockWaitMs: 150 },
              )
            ).status,
          ).toBe(503);
          expect(
            (await svc("read", { idempotency_key: "xg-k" }, { ...svcCfg, lockWaitMs: 200 }, oTok))
              .status,
          ).toBe(200);
        });
      } finally {
        await Promise.all(clients.map((c) => c.end({ timeout: 2 })));
      }
    });

    it("replay audit across 5 ops/races/double-encoded/locks and grant admission races across locks & boundaries", async () => {
      const writeBack = vi.fn(async () => {});
      const readEvent = vi.fn(async () => ({ ok: false as const, code: "fixture" }));
      const callW = (b: unknown, cfg = svcCfg, cl = sql, cred = TOKEN) =>
        handleAgentEvent(cl, cfg, b, cred, null, { writeBack, readEvent });

      for (const req of [
        { op: "create", fields: FIELDS },
        { op: "read" },
        { op: "update", version: 1, fields: { ...FIELDS, title: "v2" } },
        { op: "publish" },
        { op: "cancel" },
      ]) {
        const ik = randomUUID();
        const b = { ...req, idempotency_key: ik };
        const first = await callW(b);
        const wb0 = writeBack.mock.calls.length;
        const rep = await callW(b);
        expect([rep.status, rep.body.replayed]).toEqual([first.status, true]);
        expect(rep.body.request_id).not.toBe(first.body.request_id);
        expect(writeBack).toHaveBeenCalledTimes(wb0);
        const aud =
          await sql`SELECT result, reason_code, payload_digest FROM agent_event_audits WHERE grant_id = ${grantId} AND idempotency_key = ${ik} ORDER BY id`;
        expect(aud.map((r) => [r.result, r.reason_code, r.payload_digest])).toEqual([
          ["ok", null, await digest(b)],
          ["replayed", null, await digest(b)],
        ]);
      }

      const makeRaceProxy = (n: number) => {
        let [arrivals, raced] = [0, 0];
        const rdy = barrier();
        const isLkp = (a: unknown[]) =>
          Array.isArray(a[0]) && a[0].join("").includes("SELECT payload_digest, status, body");
        const wrapTx = (tx: postgres.TransactionSql) =>
          new Proxy(tx, {
            apply: async (t, s, a) => {
              const rows = await Reflect.apply(t, s, a);
              if (isLkp(a) && rows.length) raced++;
              return rows;
            },
          });
        const proxy = new Proxy(sql, {
          apply: async (t, s, a) => {
            const rows = await Reflect.apply(t, s, a);
            if (isLkp(a)) {
              if (++arrivals === n) rdy.release();
              await rdy.promise;
            }
            return rows;
          },
          get: (t, p) =>
            p === "begin"
              ? (fn: (tx: postgres.TransactionSql) => Promise<unknown>) =>
                  t.begin((x) => fn(wrapTx(x)))
              : Reflect.get(t, p),
        });
        return { proxy, raced: () => raced };
      };

      const rTok = `rr-${randomUUID()}`;
      const rGrant = await insertGrant(sql, rTok, { agentId: CALLER });
      const rk = randomUUID();
      const rb = { op: "create", idempotency_key: rk, fields: FIELDS };
      const crRace = makeRaceProxy(6);
      const ans = await Promise.all(
        [0, 1, 2, 3, 4, 5].map(() => callW(rb, svcCfg, crRace.proxy, rTok)),
      );
      expect(crRace.raced()).toBe(5);
      expect(
        (
          await sql`SELECT result FROM agent_event_audits WHERE grant_id = ${rGrant.id} AND idempotency_key = ${rk}`
        ).filter((r) => r.result === "replayed"),
      ).toHaveLength(5);

      writeBack.mockClear();
      const pubRace = makeRaceProxy(3);
      const pk = randomUUID();
      const pAns = await Promise.all(
        [0, 1, 2].map(() =>
          callW({ op: "publish", idempotency_key: pk }, svcCfg, pubRace.proxy, rTok),
        ),
      );
      expect([
        pAns.every((a) => a.status === 200),
        pubRace.raced(),
        writeBack.mock.calls.length,
      ]).toEqual([true, 2, 1]);

      const orig = ans.find((a) => !a.body.replayed)!;
      await sql`UPDATE agent_event_idempotency_keys SET body = ${JSON.stringify(JSON.stringify(orig.body))}::text::jsonb WHERE grant_id = ${rGrant.id} AND key = ${rk}`;
      const dblRep = await callW(rb, svcCfg, sql, rTok);
      expect(dblRep.body).toEqual({
        ...orig.body,
        replayed: true,
        request_id: dblRep.body.request_id,
      });

      for (const mode of ["grant", "audit"] as const) {
        const h = pruneClient(fixture.schemaName, `rl_${mode}`);
        try {
          await h.unsafe("BEGIN");
          if (mode === "grant")
            await h`SELECT id FROM agent_event_grants WHERE id = ${rGrant.id} FOR UPDATE`;
          else await h.unsafe("LOCK TABLE agent_event_audits IN ACCESS EXCLUSIVE MODE");
          const busy = await within(callW(rb, { ...svcCfg, lockWaitMs: 50 }, sql, rTok), 1500);
          expect([busy.status, busy.body.reason, busy.body.replayed]).toEqual([
            503,
            "operation_busy",
            undefined,
          ]);
          if (mode === "grant") {
            expect(
              await sql`SELECT grant_id, event_key, result, reason_code, payload_digest FROM agent_event_audits WHERE request_id = ${busy.body.request_id as string}`,
            ).toEqual([
              {
                grant_id: null,
                event_key: orig.body.event_key,
                result: "error",
                reason_code: "operation_busy",
                payload_digest: await digest(rb),
              },
            ]);
          }
        } finally {
          await h.unsafe("ROLLBACK");
          await h.end();
        }
      }

      const appName = `gr-${randomUUID()}`;
      const [rSql, lkr] = [
        pruneClient(fixture.schemaName, appName),
        pruneClient(fixture.schemaName, "gr_lkr"),
      ];
      const LOCK_LIKE = {
        operation: "%pg_advisory_xact_lock%",
        event: "%FOR UPDATE%",
        grant: "%FOR SHARE%",
      };
      const waitMut = async (
        cred: string,
        gId: string,
        body: Record<string, unknown>,
        bnd: "operation" | "event" | "grant",
        change: (tx: postgres.TransactionSql) => Promise<unknown>,
      ) => {
        const [locked, rel] = [barrier(), barrier()];
        let held!: postgres.TransactionSql;
        const holding = lkr.begin(async (tx) => {
          held = tx;
          if (bnd === "operation") {
            const ln =
              body.op === "create" || body.op === "read"
                ? `agent-event-grant:${gId}`
                : `agent-event:${body.event_key ?? `owned:${gId}`}`;
            await tx`SELECT pg_advisory_xact_lock(hashtextextended(${ln}, 0))`;
          } else if (bnd === "event")
            await tx`SELECT * FROM events WHERE agent_grant_id = ${gId} FOR UPDATE`;
          else await tx`SELECT id FROM agent_event_grants WHERE id = ${gId} FOR NO KEY UPDATE`;
          locked.release();
          await rel.promise;
        });
        await Promise.race([locked.promise, holding]);
        const pend = handleAgentEvent(rSql, { ...svcCfg, lockWaitMs: 10000 }, body, cred, null, {
          writeBack,
          readEvent,
        });
        try {
          await expect
            .poll(
              async () =>
                (
                  await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${appName} AND wait_event_type = 'Lock' AND query LIKE ${LOCK_LIKE[bnd]}`
                )[0]!.n,
              { timeout: 4000, interval: 10 },
            )
            .toBe(1);
          await change(held);
        } finally {
          rel.release();
          await holding;
          await pend;
        }
        return pend;
      };
      try {
        for (const [bnd, reason, op, passKey] of [
          ["operation", "grant_disabled", "create", false],
          ["operation", "grant_expired", "publish", true],
          ["event", "grant_disabled", "update", false],
          ["event", "grant_expired", "cancel", true],
          ["grant", "grant_disabled", "create", false],
          ["grant", "grant_expired", "create", false],
        ] as const) {
          const cred = `g-${randomUUID()}`;
          const { id: gId } = await insertGrant(sql, cred, { agentId: CALLER });
          const ek = op === "create" ? undefined : await createOwned(cred);
          writeBack.mockClear();
          readEvent.mockClear();
          const r = await waitMut(
            cred,
            gId,
            {
              op,
              idempotency_key: randomUUID(),
              fields: FIELDS,
              version: 1,
              ...(passKey && ek ? { event_key: ek } : {}),
            },
            bnd,
            (tx) => {
              const t = bnd === "grant" ? tx : sql;
              return reason === "grant_disabled"
                ? t`UPDATE agent_event_grants SET disabled_at = clock_timestamp() WHERE id = ${gId}`
                : t`UPDATE agent_event_grants SET expires_at = clock_timestamp() WHERE id = ${gId}`;
            },
          );
          expect([
            r.status,
            r.body.reason,
            r.body.replayed,
            writeBack.mock.calls.length,
            readEvent.mock.calls.length,
          ]).toEqual([403, reason, undefined, 0, 0]);
          await expectAudit(r, ek ?? null, "denied", reason);
        }
        for (const bnd of ["operation", "event"] as const) {
          for (const offset of [-1, 0, 1]) {
            const cred = `gb-${bnd}-${offset}-${randomUUID()}`;
            const { id: gId } = await insertGrant(sql, cred, { agentId: CALLER });
            if (bnd === "event") await createOwned(cred);
            const expiry = Date.parse("2099-07-01T00:00:00.000Z");
            let clk: ReturnType<typeof vi.spyOn> | undefined;
            try {
              const r = await waitMut(
                cred,
                gId,
                {
                  op: bnd === "operation" ? "create" : "update",
                  fields: FIELDS,
                  version: 1,
                  idempotency_key: randomUUID(),
                },
                bnd,
                async () => {
                  await sql`UPDATE agent_event_grants SET expires_at = ${new Date(expiry).toISOString()} WHERE id = ${gId}`;
                  clk = vi.spyOn(Date, "now").mockReturnValue(expiry + offset);
                },
              );
              expect(r.status).toBe(offset >= 0 ? 403 : bnd === "operation" ? 201 : 200);
            } finally {
              clk?.mockRestore();
            }
          }
        }
        const cRc = `grc-${randomUUID()}`;
        const { id: gRc } = await insertGrant(sql, cRc, { agentId: CALLER });
        const bRc = { op: "create", idempotency_key: randomUUID(), fields: FIELDS };
        const aRc = await waitMut(cRc, gRc, bRc, "operation", async () => {
          await sql`INSERT INTO agent_event_idempotency_keys (grant_id, key, payload_digest, status, body) VALUES (${gRc}, ${bRc.idempotency_key}, ${await digest(bRc)}, 201, ${JSON.stringify({ status: "draft" })}::text::jsonb)`;
          await sql`UPDATE agent_event_grants SET disabled_at = clock_timestamp() WHERE id = ${gRc}`;
        });
        expect([aRc.status, aRc.body.reason]).toEqual([403, "grant_disabled"]);
        const cInit = `gri-${randomUUID()}`;
        const { id: gInit } = await insertGrant(sql, cInit, { agentId: CALLER });
        const bInit = { op: "create", idempotency_key: randomUUID(), fields: FIELDS };
        expect((await callW(bInit, svcCfg, sql, cInit)).status).toBe(201);
        await sql`UPDATE agent_event_grants SET disabled_at = clock_timestamp() WHERE id = ${gInit}`;
        const disInit = await callW(bInit, svcCfg, sql, cInit);
        expect([disInit.status, disInit.body.reason]).toEqual([403, "grant_disabled"]);
      } finally {
        await Promise.all([rSql.end(), lkr.end()]);
      }
    });

    it("bounds busy audits, slow hit cleanup (all 5 verdicts), and receipt/Drizzle cancellations (Postgres)", async () => {
      const sdCfg = agentCfg({ callerAgentId: CALLER, lockWaitMs: 73.8 });
      const writeBack = vi.fn(async () => {});
      const [measured, holder, blocker] = ["bd_m", "bd_h", "bd_b"].map((n) =>
        pruneClient(fixture.schemaName, n),
      ) as [postgres.Sql, postgres.Sql, postgres.Sql];
      const callM = (cl: postgres.Sql, b: unknown) =>
        handleAgentEvent(cl, sdCfg, b, TOKEN, null, { writeBack });
      const assertReset = async () =>
        expect(
          (
            await within(
              measured`SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt`,
              2500,
            )
          )[0],
        ).toEqual({ st: "0", lt: "0" });
      try {
        const pid = (await measured`SELECT pg_backend_pid() AS pid`)[0]!.pid as number;
        await sql`INSERT INTO agent_event_hits (bucket, at) SELECT 'stale', now() - interval '10 minutes' FROM generate_series(1, 1005)`;
        await sql`INSERT INTO agent_event_hits (bucket, at) VALUES ('fresh', now() - interval '4 minutes')`;
        const g = {
          id: grantId,
          agent_id: CALLER,
          guild_id: sdCfg.stagingGuildId,
          expires_at: null,
          disabled_at: null,
        };
        expect(await rateLimit(measured, sdCfg, g, "read")).toBeNull();
        expect([await countBucket("stale"), await countBucket("fresh")]).toEqual([5, 1]);
        expect(await rateLimit(measured, sdCfg, g, "read")).toBeNull();
        expect([await countBucket("stale"), await countBucket("fresh")]).toEqual([0, 1]);

        for (const layer of ["outer", "inner"] as const) {
          const bucket = layer === "outer" ? `shield:${tokenHash}` : "service-mutating";
          const obs = observePg(measured, async () => {
            await sql.begin(async (tx) => {
              expect(
                (
                  await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${`agent-event-hits:mutating:${grantId}`}, 0)) AS free`
                )[0]!.free,
              ).toBe(true);
            });
          });
          await blocker.unsafe("BEGIN");
          await holder.unsafe("BEGIN");
          try {
            await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-hits:${bucket}`}, 0))`;
            await holder.unsafe("LOCK TABLE agent_event_audits IN ACCESS EXCLUSIVE MODE");
            const ans = await within(
              callM(obs.sql, { op: "create", idempotency_key: "ba-l", fields: FIELDS }),
              2500,
            );
            expectBusyEnvelope(ans);
            expect(obs.audits).toEqual([
              { inTx: true, lock: "73ms", statement: "73ms", requestId: ans.body.request_id },
            ]);
            expect(["55P03", "57014"]).toContain(obs.errors[0]!.code);
            await assertReset();
          } finally {
            await sql`SELECT pg_cancel_backend(${pid})`;
            await holder.unsafe("ROLLBACK");
            await blocker.unsafe("ROLLBACK");
          }
          await withTrigger(
            "agent_event_audits",
            "slow_busy_audit",
            "CREATE FUNCTION slow_busy_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(30); RETURN NEW; END $$; CREATE TRIGGER slow_busy_audit AFTER INSERT ON agent_event_audits FOR EACH ROW EXECUTE FUNCTION slow_busy_audit()",
            async () => {
              const obsStmt = observePg(measured);
              await blocker.unsafe("BEGIN");
              try {
                await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-hits:${bucket}`}, 0))`;
                expectBusyEnvelope(
                  await within(
                    callM(obsStmt.sql, { op: "create", idempotency_key: "ba-s", fields: FIELDS }),
                    2500,
                  ),
                );
                expect(obsStmt.errors).toContainEqual({ kind: "audit", code: "57014" });
                await assertReset();
              } finally {
                await sql`SELECT pg_cancel_backend(${pid})`;
                await blocker.unsafe("ROLLBACK");
              }
            },
          );
        }

        vi.spyOn(Math, "random").mockReturnValue(1);
        await withTrigger(
          "agent_event_hits",
          "slow_hits_cleanup",
          "CREATE FUNCTION slow_hits_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(30); RETURN OLD; END $$; CREATE TRIGGER slow_hits_cleanup AFTER DELETE ON agent_event_hits FOR EACH STATEMENT EXECUTE FUNCTION slow_hits_cleanup()",
          async () => {
            for (const verdict of [
              "inner-admit",
              "inner-refuse",
              "inner-busy",
              "outer-admit",
              "outer-refuse",
            ] as const) {
              await sql`TRUNCATE agent_event_hits`;
              await sql`INSERT INTO agent_event_hits (bucket, at) VALUES ('stale', now() - interval '10 minutes'), ('fresh', now() - interval '4 minutes')`;
              if (verdict === "inner-refuse")
                await sql`INSERT INTO agent_event_hits (bucket) VALUES (${`read:${grantId}`})`;
              if (verdict === "outer-refuse")
                await sql`INSERT INTO agent_event_hits (bucket) VALUES (${`shield:${tokenHash}`})`;
              const obsCl = observePg(measured);
              await blocker.unsafe("BEGIN");
              try {
                if (verdict === "inner-busy")
                  await blocker`SELECT pg_advisory_xact_lock(hashtextextended('agent-event-hits:service-read', 0))`;
                const ans = await within(
                  verdict.startsWith("inner")
                    ? rateLimit(obsCl.sql, { ...sdCfg, readsPerMinute: 1 }, g, "read", "cl-req")
                    : shield(obsCl.sql, { ...sdCfg, routePerMinute: 1 }, tokenHash, "cl-req", {
                        kind: "credential",
                        hash: tokenHash,
                      }),
                  2500,
                );
                if (verdict.endsWith("admit")) expect(ans).toBeNull();
                else expect(ans?.status).toBe(verdict === "inner-busy" ? 503 : 429);
                expect(obsCl.deletes[0]).toMatchObject({ inTx: true, lock: "1ms" });
                expect(obsCl.deletes[0]!.statement).toMatch(/^\d+ms$|^1s$/);
                expect(obsCl.errors).toContainEqual({ kind: "cleanup", code: "57014" });
                expect([await countBucket("stale"), await countBucket("fresh")]).toEqual([1, 1]);
                await assertReset();
                await sql.begin(async (tx) => {
                  expect(
                    (
                      await tx`SELECT pg_try_advisory_xact_lock(hashtextextended('agent-event-hits:prune', 0)) AS free`
                    )[0]!.free,
                  ).toBe(true);
                });
              } finally {
                await sql`SELECT pg_cancel_backend(${pid})`;
                await blocker.unsafe("ROLLBACK").catch(() => {});
              }
            }
          },
        );
        vi.restoreAllMocks();
        await sql`TRUNCATE agent_event_hits`;

        const cBody = (ik: string) => ({ op: "create", idempotency_key: ik, fields: FIELDS });
        await holder.unsafe("BEGIN");
        try {
          await holder`UPDATE agent_event_grants SET disabled_at = clock_timestamp() WHERE id = ${grantId}`;
          expectBusyEnvelope(await callM(measured, cBody("hd-1")));
          expect(
            await sql`SELECT result, reason_code FROM agent_event_audits WHERE idempotency_key = 'hd-1'`,
          ).toEqual([{ result: "error", reason_code: "operation_busy" }]);
          await assertReset();
        } finally {
          await holder.unsafe("ROLLBACK");
        }

        await withTrigger(
          "agent_event_idempotency_keys",
          "stall_rec",
          "CREATE FUNCTION stall_rec() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$; CREATE TRIGGER stall_rec BEFORE INSERT ON agent_event_idempotency_keys FOR EACH ROW EXECUTE FUNCTION stall_rec()",
          async () => {
            expectBusyEnvelope(await callM(measured, cBody("st-1")));
            expect(await sql`SELECT id FROM events WHERE agent_grant_id = ${grantId}`).toHaveLength(
              0,
            );
          },
        );
        const created = await callM(measured, cBody("st-1"));
        expect(created.status).toBe(201);
        const ek = created.body.event_key as string;
        expect(
          (await callM(measured, { op: "publish", idempotency_key: "pub-1", event_key: ek }))
            .status,
        ).toBe(200);
        writeBack.mockClear();

        let [wrote, inj] = [false, false];
        const errs: unknown[] = [];
        const wrap = (cl: postgres.Sql): postgres.Sql =>
          new Proxy(cl, {
            apply(t, _s, a) {
              if (
                (a[0] as TemplateStringsArray)
                  .join(" ")
                  .trim()
                  .toLowerCase()
                  .startsWith("update events set")
              )
                wrote = true;
              return Reflect.apply(t, t, a);
            },
            get(t, k) {
              if (k === "begin")
                return (fn: (tx: postgres.Sql) => Promise<unknown>) =>
                  t
                    .begin((tx) => fn(wrap(tx as unknown as postgres.Sql)))
                    .catch((e) => {
                      errs.push(e);
                      throw e;
                    });
              if (k === "unsafe")
                return (q: string, p?: never[]) => {
                  if (wrote && !inj && q.toLowerCase().includes('from "events"')) {
                    inj = true;
                    return t.unsafe("select pg_sleep(0.6)");
                  }
                  return t.unsafe(q, p);
                };
              const v = Reflect.get(t, k);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        const ub = {
          op: "update",
          idempotency_key: "dz-1",
          event_key: ek,
          version: 1,
          fields: { ...FIELDS, title: "Retried" },
        };
        expectBusyEnvelope(await callM(wrap(measured), ub));
        const dErr = errs[0] as Error & { cause: { code: string } };
        expect([inj, dErr.constructor.name, dErr.cause.code]).toEqual([
          true,
          "DrizzleQueryError",
          "57014",
        ]);
        expect(writeBack).not.toHaveBeenCalled();
        expect((await callM(measured, ub)).body.agent_version).toBe(2);
        expect((await callM(measured, ub)).body.replayed).toBe(true);
        expect(writeBack).toHaveBeenCalledTimes(1);
      } finally {
        await Promise.all([measured, holder, blocker].map((c) => c.end({ timeout: 1 })));
      }
    });
  },
);
