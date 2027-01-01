import type { Answer, Grant, Row, Tx } from "./types";
import { isPlainObject, timingSafeEqualHex } from "./payload";
import { audit } from "./audit";
import { ingressDenial } from "./envelope";

export async function lookupReplay(sql: Tx, grantId: string, key: string): Promise<Row | null> {
  const [row] =
    await sql`SELECT payload_digest, status, body, event_key FROM agent_event_idempotency_keys WHERE grant_id = ${grantId} AND key = ${key}`;
  return row ?? null;
}

export async function replayAnswer(
  sql: Tx,
  grant: Grant,
  op: string,
  replay: Row,
  dig: string,
  requestId: string,
  key: string,
): Promise<Answer> {
  if (!timingSafeEqualHex(replay.payload_digest, dig)) {
    await audit(
      sql,
      grant,
      op,
      replay.event_key,
      key,
      dig,
      requestId,
      "conflict",
      "idempotency_conflict",
    );
    return {
      status: 409,
      body: ingressDenial(
        "idempotency_conflict",
        "This idempotency key was already used with a different payload. A key identifies one operation.",
        requestId,
      ),
    };
  }
  let decoded: unknown = replay.body;
  if (typeof decoded === "string") {
    for (let i = 0; i < 3 && typeof decoded === "string"; i++) {
      try {
        decoded = JSON.parse(decoded);
      } catch {
        decoded = undefined;
        break;
      }
    }
  }
  if (!isPlainObject(decoded)) {
    await audit(
      sql,
      grant,
      op,
      replay.event_key,
      key,
      dig,
      requestId,
      "conflict",
      "idempotency_conflict",
    );
    return {
      status: 409,
      body: {
        ...ingressDenial(
          "idempotency_conflict",
          "The stored response for this request could not be decoded.",
          requestId,
        ),
        next: "Read the existing event to check its current state.",
      },
    };
  }
  await audit(sql, grant, op, replay.event_key, key, dig, requestId, "replayed", null);
  return {
    status: replay.status,
    body: { ...decoded, replayed: true, request_id: requestId },
  };
}
