import type { Sql } from "postgres";
import { createLogBudget } from "../log-budget";
import type { Answer, IngressConfig } from "./types";
import { audit, auditOperationBusy } from "./audit";
import { ingressDenial } from "./envelope";
import { pruneAgentEventHits } from "./prune-hits";
import { throttleEnvelope } from "./rate-limit";
import { isIngressBusy, setIngressDeadlines } from "./deadline";

export type ShieldBucketClass = { kind: "credential"; hash: string } | { kind: "anonymous" };

export const SHIELD_REFUSAL_AUDIT_RATE = 0.01;

export const shieldRefusalCounters = { credential: 0, anonymous: 0 };

const takeShieldLogToken = createLogBudget("agent-events.shield.refused.shed");

export function __resetShieldRefusalCountersForTests(): void {
  shieldRefusalCounters.credential = 0;
  shieldRefusalCounters.anonymous = 0;
}

export async function shield(
  sql: Sql,
  cfg: IngressConfig,
  shieldKey: string,
  requestId: string,
  bucketClass: ShieldBucketClass,
): Promise<Answer | null> {
  const bucket = `shield:${shieldKey}`;
  let retryAfter: number | null = null;
  try {
    const wait = await sql.begin(async (tx) => {
      await setIngressDeadlines(tx, cfg.lockWaitMs);
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-hits:${bucket}`}, 0))`;
      const [r] =
        await tx`SELECT count(*)::int AS n, coalesce(ceil(extract(epoch FROM (min(at) + interval '60 seconds' - statement_timestamp()))), 1)::int AS wait
                           FROM agent_event_hits WHERE bucket = ${bucket} AND at > statement_timestamp() - interval '60 seconds'`;
      if (r!.n >= cfg.routePerMinute) return Math.max(1, r!.wait) as number;
      await tx`INSERT INTO agent_event_hits (bucket) VALUES (${bucket})`;
      return null as number | null;
    });
    await pruneAgentEventHits(sql);
    if (wait === null) return null;
    retryAfter = wait;
  } catch (err) {
    if (isIngressBusy(err)) {
      await auditOperationBusy(sql, cfg.lockWaitMs, null, "unknown", null, null, null, requestId);
      return {
        status: 503,
        body: ingressDenial(
          "operation_busy",
          "The ingress is busy admitting requests. Retry with the same idempotency key.",
          requestId,
        ),
      };
    }
    throw err;
  }
  shieldRefusalCounters[bucketClass.kind] += 1;
  if (Math.random() < SHIELD_REFUSAL_AUDIT_RATE) {
    const operation = bucketClass.kind === "credential" ? "shield:credential" : "shield:anonymous";
    const dig = bucketClass.kind === "credential" ? bucketClass.hash : null;
    const auditTimeoutMs = Math.max(1, Math.floor(cfg.lockWaitMs));
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL lock_timeout = '${auditTimeoutMs}ms'`);
        await tx.unsafe(`SET LOCAL statement_timeout = '${auditTimeoutMs}ms'`);
        await audit(tx, null, operation, null, null, dig, requestId, "denied", "rate_limited");
      });
    } catch (err) {
      if (isIngressBusy(err)) {
        return {
          status: 503,
          body: ingressDenial(
            "operation_busy",
            "The ingress is busy admitting requests. Retry with the same idempotency key.",
            requestId,
          ),
        };
      }
      throw err;
    }
  }
  if (takeShieldLogToken())
    console.warn("agent-events.shield.refused", {
      bucket_class: bucketClass.kind,
      outcome: "rate_limited",
    });
  return throttleEnvelope(retryAfter ?? 1, requestId);
}
