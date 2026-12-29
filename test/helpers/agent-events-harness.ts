import type postgres from "postgres";
import { expect, vi } from "vitest";
import { type Answer, DEFAULT_CONFIG, type IngressConfig } from "../../src/agent-events/service";
import { sha256Hex } from "../../src/bot/signer";
import { clearAuditRows } from "./audit-rows";
import type { FakeAgentDb, FakeGrant } from "./fake-agent-ingress-db";

export const CALLER = "agent-under-test";
export const STAGING = DEFAULT_CONFIG.stagingGuildId;
export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const REFUSAL_KEYS = ["code", "message", "next", "reason", "request_id"];
export const KEYS_429 = [...REFUSAL_KEYS, "retry_after"];
export const BASE_FIELDS = {
  title: "Agent proof event",
  game: "Helldivers 2",
  description: "One uniquely labelled staging proof.",
  starts_at: "2099-10-01 20:00",
  ends_at: "2099-10-01 22:00",
  timezone: "Europe/London",
  location: "Voice: General",
  capacity: 4,
};

export const agentCfg = (o: Partial<IngressConfig> = {}): IngressConfig => ({
  ...DEFAULT_CONFIG,
  enabled: true,
  callerAgentId: CALLER,
  lockWaitMs: 50,
  ...o,
});
export const liveGrant = (o: Partial<FakeGrant> = {}): FakeGrant => ({
  id: "grant-fixture-1",
  agent_id: CALLER,
  guild_id: STAGING,
  expires_at: null,
  disabled_at: null,
  ...o,
});
export const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;

export function noFetch() {
  const spy = vi.fn(async () => {
    throw new Error("fetch must not be called");
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}
export function silenceConsole() {
  for (const m of ["log", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation(() => {});
}
export function deepBody(idempotencyKey = "deep-001", depth = 500): Record<string, unknown> {
  const body: Record<string, unknown> = { op: "create", idempotency_key: idempotencyKey };
  let cur = body;
  for (let i = 0; i < depth; i++) cur = (cur.nest = {}) as Record<string, unknown>;
  return body;
}
export function expectBusyEnvelope(answer: Answer) {
  expect(answer.status).toBe(503);
  const { request_id, ...body } = answer.body;
  expect(body).toMatchObject({
    code: "operation_busy",
    reason: "operation_busy",
    next: "Retry with the same idempotency key.",
  });
  expect(request_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(answer.headers ?? {}).not.toHaveProperty("Retry-After");
  expect(JSON.stringify({ ...answer, body })).not.toMatch(
    /pg_sleep|57014|55P03|Drizzle|PostgresError|private synthetic|exception|stack|statement_timeout|lock_timeout/,
  );
}
export async function expectSecretFree(answer: Answer, audits: unknown, credential: string) {
  const dump = JSON.stringify({ answer, audits });
  expect(dump).not.toContain(credential);
  expect(dump).not.toContain(await sha256Hex(credential));
}
export async function expectPgSecretFree(sql: postgres.Sql, credential: string, verifier?: string) {
  const dump = JSON.stringify(await sql`SELECT * FROM agent_event_audits`);
  expect(dump).not.toContain(credential);
  expect(dump).not.toContain(verifier ?? (await sha256Hex(credential)));
}

export type TxScope = {
  id: number;
  settled: boolean;
  locks: string[];
  settings: string[];
  events: StmtRec[];
};
export type StmtRec = { scope: TxScope | null; kind: string; text: string; values: unknown[] };
export type FaultSite =
  | "shield-count"
  | "grant-lookup"
  | "replay-lookup"
  | "inner-count"
  | "operation-work"
  | "deny-audit"
  | "deny-deep-audit"
  | "deny-rate-audit"
  | "all-audits"
  | "shield-lock"
  | "inner-lock"
  | "operation-lock"
  | "shield-audit"
  | "grant-lock";

export const makeSeededEvent = (o: Record<string, unknown> = {}) => ({
  id: "evt-seeded-1",
  event_key: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  agent_grant_id: "grant-fixture-1",
  ...BASE_FIELDS,
  game: BASE_FIELDS.game as string | null,
  description: BASE_FIELDS.description as string | null,
  starts_at: new Date("2099-07-01T19:00:00.000Z"),
  ends_at: new Date("2099-07-01T21:00:00.000Z"),
  capacity: 2 as number | null,
  status: "published" as "draft" | "published" | "cancelled" | "past",
  agent_version: 1,
  proof_marker: "agent-proof-seeded",
  discord_event_id: "discord-event-seeded" as string | null,
  updates: 0,
  ...o,
});
export type SeededEventRow = ReturnType<typeof makeSeededEvent>;

const SQL_KINDS: [RegExp, string][] = [
  [/pg_try_advisory_xact_lock/, "try-lock"],
  [/delete from agent_event_hits/, "prune-delete"],
  [/set local/, "setting"],
  [/pg_advisory_xact_lock/, "lock"],
  [/from agent_event_grants where verifier_hash/, "grant-lookup"],
  [/for (?:key )?share/, "grant-lock"],
  [/expires_at_ms/, "grant-check"],
  [/from agent_event_idempotency_keys where grant_id/, "replay-lookup"],
  [/insert into agent_event_idempotency_keys/, "idem-insert"],
  [/insert into agent_event_audits/, "audit-insert"],
  [/insert into agent_event_hits/, "hit-insert"],
  [/count\(\*\).*agent_event_hits/, "hit-count"],
  [/update events set status/, "event-status-update"],
  [/update events set/, "event-update"],
  [/select \* from events where agent_grant_id/, "owned-by-grant"],
  [/select \* from events where event_key/, "owned-by-key"],
  [/count\(\*\).*from events/, "event-count"],
  [/insert into events/, "event-insert"],
];
const classify = (text: string) => SQL_KINDS.find(([re]) => re.test(text))?.[1] ?? "other";

export type ObserveOpts = {
  pgTextNul?: boolean;
  tryLockGot?: boolean;
  fault?: { site: FaultSite; code?: string; error?: unknown };
  auditFault?: Error;
  deleteGrantOnReplay?: string;
  afterIdemWait?: "live" | "disabled" | "removed" | "clock";
  onIdemWait?: () => void;
  onGrantCheck?: (
    checkNum: number,
    sawGrantLock: boolean,
  ) => "live" | "disabled" | "expired" | "removed";
  seededEvent?: SeededEventRow;
  delaySettingMs?: number;
  delayAuditMs?: number;
};

export function observeFakeDb(fake: FakeAgentDb, opts: ObserveOpts = {}) {
  const scopes: TxScope[] = [];
  const stmts: StmtRec[] = [];
  const auditRows: Record<string, unknown>[] = [];
  const auditAttempts: { scope: TxScope | null; values: unknown[]; settled: boolean }[] = [];
  const order: string[] = [];
  let [active, replayLookups, grantChecks, consumed, idemWaited, sawGrantLock] = [
    0,
    0,
    0,
    false,
    false,
    false,
  ];
  let afterWait = opts.afterIdemWait ?? "live";
  const fErr = opts.fault
    ? (opts.fault.error ??
      Object.assign(new Error("private synthetic statement exception"), { code: opts.fault.code }))
    : null;

  const FAULT_MATCH: Record<FaultSite, (k: string, v: unknown[]) => boolean> = {
    "shield-count": (k, v) => k === "hit-count" && String(v[0]).startsWith("shield:"),
    "inner-count": (k, v) => k === "hit-count" && !String(v[0]).startsWith("shield:"),
    "grant-lookup": (k) => k === "grant-lookup",
    "replay-lookup": (k) => k === "replay-lookup" && replayLookups === 1,
    "operation-work": (k) => k === "event-insert",
    "deny-audit": (k, v) => k === "audit-insert" && v[6] === "denied" && v[7] === "wrong_caller",
    "deny-deep-audit": (k, v) => k === "audit-insert" && v[7] === "payload_too_deep",
    "deny-rate-audit": (k, v) =>
      k === "audit-insert" && v[6] === "denied" && v[7] === "rate_limited",
    "all-audits": (k) => k === "audit-insert",
    "shield-lock": (k, v) => k === "lock" && String(v[0]).startsWith("agent-event-hits:shield:"),
    "inner-lock": (k, v) => k === "lock" && String(v[0]) === "agent-event-hits:service-mutating",
    "operation-lock": (k, v) => k === "lock" && String(v[0]).startsWith("agent-event-grant:"),
    "shield-audit": (k, v) => k === "audit-insert" && String(v[1]).startsWith("shield:"),
    "grant-lock": (k) => k === "grant-lock",
  };
  const hitsFault = (k: string, v: unknown[]) =>
    Boolean(
      opts.fault &&
        (opts.fault.site === "all-audits" || !consumed) &&
        FAULT_MATCH[opts.fault.site](k, v),
    );

  function wrap(raw: postgres.Sql, scope: TxScope | null): postgres.Sql {
    return new Proxy(raw, {
      apply(target, _self, args) {
        const [strings, ...values] = args as [TemplateStringsArray, ...unknown[]];
        const head = strings[0] ?? "";
        const rawText = strings.join(" ");
        const kind = classify(rawText.replace(/\s+/g, " ").toLowerCase());
        if (kind === "replay-lookup" && ++replayLookups === 1 && opts.deleteGrantOnReplay)
          fake.removeGrantById(opts.deleteGrantOnReplay);
        if (kind === "grant-lock") sawGrantLock = true;
        if (kind === "lock") {
          const name = String(values[0] ?? "");
          scope?.locks.push(name);
          if (name.startsWith("agent-event-idempotency:")) {
            order.push("idempotency-lock");
            if (!idemWaited) {
              idemWaited = true;
              opts.onIdemWait?.();
            }
          } else order.push(name.startsWith("agent-event-hits:") ? "hits-lock" : "operation-lock");
        } else if (kind !== "other" && kind !== "setting") order.push(kind);

        const rec: StmtRec = { scope, kind, text: rawText.replace(/\s+/g, " ").trim(), values };
        stmts.push(rec);
        scope?.events.push(rec);
        if (opts.pgTextNul && values.some((x) => typeof x === "string" && x.includes("\u0000")))
          return Promise.reject(Object.assign(new Error("UTF8 0x00"), { code: "22021" }));
        if (kind === "audit-insert") {
          const settled = scopes.filter((s) => s.locks.length > 0).every((s) => s.settled);
          auditAttempts.push({ scope, values, settled });
          if (opts.auditFault) return Promise.reject(opts.auditFault);
          if (hitsFault(kind, values)) {
            consumed = true;
            return Promise.reject(fErr);
          }
          const cols = (head.match(/\(([^)]*)\)/)?.[1] ?? "").split(",").map((c) => c.trim());
          const row = Object.fromEntries(
            cols.filter(Boolean).map((c, i) => [c, values[i] ?? null]),
          );
          return (async () => {
            if (opts.delayAuditMs) await new Promise((r) => setTimeout(r, opts.delayAuditMs));
            else for (let i = 0; i < 8; i++) await Promise.resolve();
            auditRows.push(row);
            return Reflect.apply(target, target, args);
          })();
        }
        if (hitsFault(kind, values)) {
          consumed = true;
          return Promise.reject(fErr);
        }
        if (kind === "try-lock") return Promise.resolve([{ got: opts.tryLockGot ?? true }]);
        if (kind === "prune-delete" || kind === "setting") return Promise.resolve([]);
        if (kind === "grant-lock" && idemWaited && afterWait === "removed")
          return Promise.resolve([]);
        if (kind === "grant-check") {
          const n = ++grantChecks;
          const mode = opts.onGrantCheck?.(n, sawGrantLock);
          if (mode === "removed") return Promise.resolve([]);
          if (mode === "disabled")
            return Promise.resolve([{ expires_at_ms: null, disabled: true }]);
          if (mode === "expired")
            return Promise.resolve([{ expires_at_ms: Date.now() - 1000, disabled: false }]);
          if (idemWaited) {
            if (afterWait === "removed") return Promise.resolve([]);
            if (afterWait === "disabled")
              return (
                Reflect.apply(target, target, args) as Promise<Record<string, unknown>[]>
              ).then((rows) => rows.map((r) => ({ ...r, disabled: true })));
          }
        }
        if (opts.seededEvent) {
          const ev = opts.seededEvent;
          if (kind === "event-status-update") {
            ev.status = values[0] as SeededEventRow["status"];
            ev.updates++;
            return Promise.resolve([]);
          }
          if (kind === "event-update") {
            ev.updates++;
            return Promise.resolve([]);
          }
          if (kind === "owned-by-grant") return Promise.resolve([{ ...ev }]);
          if (kind === "owned-by-key")
            return Promise.resolve(values[0] === ev.event_key ? [{ ...ev }] : []);
          if (kind === "event-count") return Promise.resolve([{ n: 1 }]);
        }
        return Reflect.apply(target, target, args);
      },
      get(target, key) {
        if (key === "unsafe")
          return async (text: string) => {
            if (opts.delaySettingMs)
              await new Promise((r) =>
                setTimeout(
                  r,
                  text.includes("lock_timeout") ? opts.delaySettingMs! * 2 : opts.delaySettingMs!,
                ),
              );
            else {
              const ticks = text.includes("lock_timeout") ? 6 : 1;
              for (let i = 0; i < ticks; i++) await Promise.resolve();
            }
            scope?.settings.push(text);
            const rec: StmtRec = { scope, kind: "setting", text, values: [] };
            stmts.push(rec);
            scope?.events.push(rec);
            return [];
          };
        if (key === "begin")
          return async (fn: (tx: postgres.Sql) => Promise<unknown>) => {
            const tx: TxScope = {
              id: scopes.length + 1,
              settled: false,
              locks: [],
              settings: [],
              events: [],
            };
            scopes.push(tx);
            active++;
            try {
              return await fn(wrap(target, tx));
            } finally {
              tx.settled = true;
              active--;
            }
          };
        return Reflect.get(target, key);
      },
    });
  }

  return {
    sql: wrap(fake.sql, null),
    scopes,
    stmts,
    auditRows,
    auditAttempts,
    order,
    error: fErr,
    active: () => active,
    count: (kind: string) => stmts.filter((s) => s.kind === kind).length,
    first: (kind: string) => stmts.find((s) => s.kind === kind),
    scopeWithLock: (p: string) => scopes.find((s) => s.locks.some((l) => l.startsWith(p))),
    setAfterWait: (next: "live" | "disabled" | "removed" | "clock") => {
      afterWait = next;
    },
  };
}

export function expectBoundedBefore(
  scope: TxScope | null | undefined,
  wait: number,
  workKinds: string[],
  label: string,
) {
  const ms = Math.max(1, Math.floor(wait));
  expect(scope, label).toBeTruthy();
  const ev = scope!.events;
  const wi = ev.findIndex((e) => workKinds.includes(e.kind));
  const si = ev.findIndex(
    (e) => e.kind === "setting" && e.text === `SET LOCAL statement_timeout = '${ms}ms'`,
  );
  const li = ev.findIndex(
    (e) => e.kind === "setting" && e.text === `SET LOCAL lock_timeout = '${ms}ms'`,
  );
  expect(wi >= 0 && si >= 0 && li >= 0 && si < wi && li < wi, label).toBe(true);
  for (const [index, event] of ev.entries()) {
    if (!workKinds.includes(event.kind)) continue;
    for (const setting of ["statement_timeout", "lock_timeout"]) {
      const last = ev
        .slice(0, index)
        .filter((e) => e.kind === "setting" && e.text.includes(`SET LOCAL ${setting} =`))
        .at(-1);
      expect(last?.text, `${label} ${setting}`).toBe(`SET LOCAL ${setting} = '${ms}ms'`);
    }
  }
}

export class DbOutageError extends Error {
  code = "ECONNREFUSED";
}
export function outageSql(fakeSql?: postgres.Sql): postgres.Sql {
  const fail = async () => {
    throw new DbOutageError("store down");
  };
  if (!fakeSql)
    return Object.assign(fail, { unsafe: fail, end: fail, begin: fail }) as unknown as postgres.Sql;
  const run = (async (s: TemplateStringsArray, ...v: unknown[]) => {
    if ((s[0] ?? "").includes("FROM agent_event_grants WHERE verifier_hash")) return fail();
    return (fakeSql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>)(
      s,
      ...v,
    );
  }) as unknown as postgres.Sql;
  const f = fakeSql as unknown as Record<string, unknown>;
  return Object.assign(run, {
    unsafe: f.unsafe,
    end: f.end,
    begin: async (fn: (tx: postgres.Sql) => Promise<unknown>) => fn(run),
  });
}
export function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}
export async function resetAgentTables(sql: postgres.Sql) {
  await sql`DELETE FROM agent_event_idempotency_keys`;
  await clearAuditRows(sql, ["agent_event_audits"]);
  await sql`DELETE FROM agent_event_hits`;
  await sql`DELETE FROM agent_event_grants`;
}
export async function withHeldLock<T>(sql: postgres.Sql, name: string, run: () => Promise<T>) {
  const [locked, rel] = [barrier(), barrier()];
  const holding = sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
    locked.release();
    await rel.promise;
  });
  await Promise.race([locked.promise, holding]);
  try {
    return await run();
  } finally {
    rel.release();
    await holding;
  }
}
export async function insertGrant(
  sql: postgres.Sql,
  credential: string,
  opts: { agentId?: string; guildId?: string; expiresAtSql?: string; disabledAtSql?: string } = {},
): Promise<{ id: string; verifier: string }> {
  const verifier = await sha256Hex(credential);
  const c = `${opts.expiresAtSql ? ",expires_at" : ""}${opts.disabledAtSql ? ",disabled_at" : ""}`;
  const v = `${opts.expiresAtSql ? `,${opts.expiresAtSql}` : ""}${opts.disabledAtSql ? `,${opts.disabledAtSql}` : ""}`;
  const q = `INSERT INTO agent_event_grants (agent_id,company_id,guild_id,verifier_hash${c}) VALUES ($1,'fixture-company',$2,$3${v}) RETURNING id`;
  const [row] = await sql.unsafe<{ id: string }[]>(q, [
    opts.agentId ?? CALLER,
    opts.guildId ?? STAGING,
    verifier,
  ]);
  return { id: row!.id, verifier };
}
