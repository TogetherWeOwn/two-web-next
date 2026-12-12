import type { Sql } from "postgres";
import type { Grant, Tx } from "./types";
import { storedEventKey } from "./payload";
import { isIngressBusy } from "./deadline";

export async function audit(
  sql: Tx,
  grant: Grant | null,
  operation: string,
  eventKey: string | null,
  key: string | null,
  dig: string | null,
  requestId: string,
  result: string,
  reason: string | null,
): Promise<void> {
  await sql`INSERT INTO agent_event_audits (grant_id, operation, event_key, idempotency_key, payload_digest, request_id, result, reason_code)
            VALUES (${grant?.id ?? null}, ${operation.slice(0, 32)}, ${storedEventKey(eventKey)}, ${key}, ${dig}, ${requestId}, ${result}, ${reason})`;
}

export type BusyAuditOutcome = "audited" | "timeout";

export async function auditOperationBusy(
  sql: Sql,
  lockWaitMs: number,
  grant: Grant | null,
  operation: string,
  eventKey: string | null,
  key: string | null,
  dig: string | null,
  requestId: string,
): Promise<BusyAuditOutcome> {
  const timeoutMs = Math.max(1, Math.floor(lockWaitMs));
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${timeoutMs}ms'`);
      await tx.unsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
      let effectiveGrant = grant;
      if (grant) {
        const [live] =
          await tx`SELECT id FROM agent_event_grants WHERE id = ${grant.id} FOR KEY SHARE`;
        if (!live) effectiveGrant = null;
      }
      await audit(
        tx,
        effectiveGrant,
        operation,
        eventKey,
        key,
        dig,
        requestId,
        "error",
        "operation_busy",
      );
    });
    return "audited";
  } catch (err) {
    if (isIngressBusy(err)) return "timeout";
    throw err;
  }
}
