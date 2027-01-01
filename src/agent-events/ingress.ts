import type { Sql } from "postgres";
import { sha256Hex } from "../bot/signer";
import { retireAnonEventCaches } from "../events/anon-cache";
import { retireHomeGuestCache } from "../home-cache";
import { retireApiPublicEventCache } from "../public-data/cache";
import type { Answer, Grant, IngressConfig, IngressEffects, Op } from "./types";
import { OPS } from "./types";
import {
  digest,
  hasIngressControlBytes,
  isPlainObject,
  PAYLOAD_TOO_DEEP_MESSAGE,
  PayloadTooDeepError,
  storedEventKey,
  ulid,
} from "./payload";
import { audit, auditOperationBusy } from "./audit";
import { ingressDenial } from "./envelope";
import { normalizeClientIp } from "../throttle";
import { checkGrant, findGrant } from "./grants";
import { shield } from "./shield";
import { lookupReplay, replayAnswer } from "./idempotency";
import { rateLimit } from "./rate-limit";
import { execute } from "./dispatch";
import { isIngressBusy, setIngressDeadlines } from "./deadline";

export const MAX_BEARER_CREDENTIAL_LENGTH = 512;

const PRE_AUTH_REFUSAL_WARN_RATE = 0.01;
function warnPreAuthRefusal(requestId: string): void {
  if (Math.random() >= PRE_AUTH_REFUSAL_WARN_RATE) return;
  console.warn("agent-events.ingress.pre_auth_refusal", { request_id: requestId });
}

export async function handleAgentEvent(
  sql: Sql,
  cfg: IngressConfig,
  body: unknown,
  credential: string | null,
  clientIp: string | null = null,
  effects: IngressEffects = {},
): Promise<Answer> {
  const admitted = await admitAgentEvent(sql, cfg, credential, clientIp, effects);
  return "handle" in admitted ? admitted.handle(body) : admitted;
}

/** Admission binds the body handler to this hit; HTTP callers run the byte cap first, so admission sees only bounded, buffered bodies. */
export async function admitAgentEvent(
  sql: Sql,
  cfg: IngressConfig,
  credential: string | null,
  clientIp: string | null = null,
  effects: IngressEffects = {},
): Promise<Answer | { handle: (body: unknown) => Promise<Answer> }> {
  const requestId = ulid();

  if (credential !== null && credential.length > MAX_BEARER_CREDENTIAL_LENGTH) {
    warnPreAuthRefusal(requestId);
    return {
      status: 401,
      body: ingressDenial("unauthenticated", "A valid machine credential is required.", requestId),
    };
  }

  const shieldKey = credential
    ? await sha256Hex(credential)
    : `ip:${normalizeClientIp(clientIp ?? "unknown")}`;
  const shielded = await shield(
    sql,
    cfg,
    shieldKey,
    requestId,
    credential ? { kind: "credential", hash: shieldKey } : { kind: "anonymous" },
  );
  if (shielded) return shielded;
  return { handle: (body) => processAgentEvent(sql, cfg, body, credential, requestId, effects) };
}

async function processAgentEvent(
  sql: Sql,
  cfg: IngressConfig,
  body: unknown,
  credential: string | null,
  requestId: string,
  effects: IngressEffects,
): Promise<Answer> {
  const doc: Record<string, unknown> = isPlainObject(body) ? body : {};

  const busy = async (
    grant: Grant | null,
    op: string,
    eventKey: string | null,
    key: string | null,
    dig: string | null,
  ): Promise<Answer> => {
    await auditOperationBusy(sql, cfg.lockWaitMs, grant, op, eventKey, key, dig, requestId);
    return {
      status: 503,
      body: ingressDenial(
        "operation_busy",
        "The ingress is busy admitting requests. Retry with the same idempotency key.",
        requestId,
      ),
    };
  };
  const auditedDenial = async (
    grant: Grant | null,
    op: string,
    eventKey: string | null,
    key: string | null,
    dig: string,
    result: string,
    reason: string,
    answer: Answer,
  ): Promise<Answer> => {
    try {
      await sql.begin(async (tx) => {
        await setIngressDeadlines(tx, cfg.lockWaitMs);
        await audit(tx, grant, op, eventKey, key, dig, requestId, result, reason);
      });
    } catch (err) {
      if (!isIngressBusy(err)) throw err;
      return busy(grant, op, eventKey, key, dig);
    }
    return answer;
  };
  let grant: Grant | null = null;
  if (credential) {
    try {
      grant = await sql.begin(async (tx) => {
        await setIngressDeadlines(tx, cfg.lockWaitMs);
        return findGrant(tx, credential);
      });
    } catch (err) {
      if (!isIngressBusy(err)) throw err;
      return busy(null, "unknown", null, null, null);
    }
  }
  if (!grant) {
    warnPreAuthRefusal(requestId);
    if (hasIngressControlBytes(doc.op) || hasIngressControlBytes(doc.idempotency_key)) {
      return {
        status: 422,
        body: ingressDenial(
          "validation_failed",
          "The `op` and `idempotency_key` fields must not contain control characters.",
          requestId,
        ),
      };
    }
    return {
      status: 401,
      body: ingressDenial("unauthenticated", "A valid machine credential is required.", requestId),
    };
  }

  let dig: string;
  try {
    dig = await digest(isPlainObject(body) ? body : {});
  } catch (err) {
    if (err instanceof PayloadTooDeepError) {
      return auditedDenial(
        grant,
        "unknown",
        null,
        null,
        "unhashable",
        "denied",
        "payload_too_deep",
        {
          status: 422,
          body: ingressDenial("payload_too_deep", PAYLOAD_TOO_DEEP_MESSAGE, requestId),
        },
      );
    }
    throw err;
  }

  const rawOp = doc.op;
  const rawKey = doc.idempotency_key;
  const auditOp =
    typeof rawOp === "string" && rawOp !== "" && !hasIngressControlBytes(rawOp)
      ? rawOp.slice(0, 32)
      : "unknown";
  const auditKey =
    typeof rawKey === "string" &&
    rawKey !== "" &&
    rawKey.length <= 255 &&
    !hasIngressControlBytes(rawKey)
      ? rawKey
      : null;
  const deny = async (
    grant: Grant | null,
    op: string,
    key: string | null,
    result: string,
    reason: string,
    status: number,
    message: string,
    eventKey: string | null = null,
  ): Promise<Answer> => {
    return auditedDenial(grant, op, eventKey, key, dig, result, reason, {
      status,
      body: ingressDenial(reason, message, requestId),
    });
  };

  if (!cfg.enabled) {
    return deny(
      null,
      auditOp,
      auditKey,
      "denied",
      "ingress_disabled",
      404,
      "The agent event ingress is not enabled in this environment.",
    );
  }

  const op = doc.op;
  const idem = doc.idempotency_key;
  if (typeof op !== "string" || typeof idem !== "string" || idem === "" || idem.length > 255) {
    return deny(
      null,
      auditOp,
      auditKey,
      "denied",
      "validation_failed",
      422,
      "The request needs a string `op` and a non-empty string `idempotency_key` (max 255 characters).",
    );
  }

  // Control bytes in the machine envelope never reach the store: PostgreSQL
  // `text` rejects NUL (22021), so auditing the raw value would turn this
  // denial into a 500. Refused before auth, grant, replay, rate-limit and
  // audit — no audit row, no replay write, no hostile byte in any INSERT.
  if (hasIngressControlBytes(op) || hasIngressControlBytes(idem)) {
    return {
      status: 422,
      body: ingressDenial(
        "validation_failed",
        "The `op` and `idempotency_key` fields must not contain control characters.",
        requestId,
      ),
    };
  }

  if (!(OPS as readonly string[]).includes(op))
    return deny(
      grant,
      op,
      idem,
      "denied",
      "forbidden_action",
      403,
      "Unknown operation. Only create, read, update, publish and cancel are admitted.",
    );
  if (grant.expires_at && new Date(grant.expires_at).getTime() <= Date.now())
    return deny(
      grant,
      op,
      idem,
      "denied",
      "grant_expired",
      403,
      "The grant has expired. Expiry rejects ingress and dispatch alike.",
    );
  if (grant.disabled_at)
    return deny(
      grant,
      op,
      idem,
      "denied",
      "grant_disabled",
      403,
      "The grant has been disabled by its provisioning owner.",
    );

  if (cfg.callerAgentId === "" || grant.agent_id !== cfg.callerAgentId) {
    return deny(
      grant,
      op,
      idem,
      "denied",
      "wrong_caller",
      403,
      "This grant is not the admitted caller for the agent event ingress.",
    );
  }
  if (cfg.stagingGuildId !== "" && grant.guild_id !== cfg.stagingGuildId) {
    const prod = cfg.productionGuildId !== "" && grant.guild_id === cfg.productionGuildId;
    return deny(
      grant,
      op,
      idem,
      "denied",
      prod ? "production_guild" : "wrong_audience",
      403,
      prod
        ? "This grant is bound to the production guild, which the agent event ingress never serves."
        : "This grant is not bound to the admitted staging guild.",
    );
  }
  if (
    doc.guild_id !== undefined &&
    doc.guild_id !== null &&
    (typeof doc.guild_id !== "string" || doc.guild_id !== grant.guild_id)
  ) {
    return deny(
      grant,
      op,
      idem,
      "denied",
      "wrong_guild",
      403,
      "This grant is bound to one guild; the supplied guild is rejected.",
    );
  }

  let replay: Awaited<ReturnType<typeof lookupReplay>>;
  try {
    replay = await sql.begin(async (tx) => {
      await setIngressDeadlines(tx, cfg.lockWaitMs);
      return lookupReplay(tx, grant.id, idem);
    });
  } catch (err) {
    if (!isIngressBusy(err)) throw err;
    return busy(grant, op, null, idem, dig);
  }
  if (!replay) {
    const limited = await rateLimit(sql, cfg, grant, op as Op, requestId);
    if (limited) {
      if (limited.status === 503 && limited.body.reason === "operation_busy") {
        await auditOperationBusy(sql, cfg.lockWaitMs, grant, op, null, idem, dig, requestId);
        return {
          status: limited.status,
          body: { ...limited.body, request_id: requestId },
          ...(limited.headers ? { headers: limited.headers } : {}),
        };
      }
      return auditedDenial(grant, op, null, idem, dig, "denied", "rate_limited", limited);
    }
  }

  let replaying = !!replay;
  let eventKeyIn = replay ? replay.event_key : storedEventKey(doc.event_key);
  try {
    const lockName =
      op === "create" || op === "read"
        ? `agent-event-grant:${grant.id}`
        : `agent-event:${eventKeyIn ?? `owned:${grant.id}`}`;
    const committed = await sql.begin(async (tx) => {
      await setIngressDeadlines(tx, cfg.lockWaitMs);
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-event-idempotency:${grant.id}:${idem}`}, 0))`;
      if (replay) {
        const refused = await checkGrant(tx, grant, op, idem, dig, requestId, eventKeyIn, true);
        if (refused) return refused;
        return replayAnswer(tx, grant, op, replay, dig, requestId, idem);
      }
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockName}, 0))`;
      const refused = await checkGrant(tx, grant, op, idem, dig, requestId, eventKeyIn);
      if (refused) return refused;
      const raced = await lookupReplay(tx, grant.id, idem);
      if (raced) {
        const refused = await checkGrant(tx, grant, op, idem, dig, requestId, eventKeyIn, true);
        if (refused) return refused;
        replaying = true;
        eventKeyIn = raced.event_key;
        return replayAnswer(tx, grant, op, raced, dig, requestId, idem);
      }

      const out = await execute(tx, grant, op as Op, doc, idem, dig, requestId, effects);
      if (out.stored) {
        // Bind encoded JSON as text so postgres.js cannot JSON-encode it again.
        // Drizzle's transparent serializers must not change the stored shape.
        await tx`INSERT INTO agent_event_idempotency_keys (grant_id, key, payload_digest, status, body, event_key)
                 VALUES (${grant.id}, ${idem}, ${dig}, ${out.status}, ${JSON.stringify(out.body)}::text::jsonb, ${out.eventKey ?? null})`;
      }
      return { status: out.status, body: out.body, writeBack: out.writeBack };
    });
    if (
      !replaying &&
      (op === "create" || op === "update" || op === "publish" || op === "cancel") &&
      (committed.status === 200 || committed.status === 201)
    ) {
      retireAnonEventCaches();
      retireApiPublicEventCache();
      await retireHomeGuestCache();
    }
    if ("writeBack" in committed && committed.writeBack)
      await effects.writeBack?.(committed.writeBack);
    return { status: committed.status, body: committed.body };
  } catch (err) {
    if (isIngressBusy(err)) {
      await auditOperationBusy(
        sql,
        cfg.lockWaitMs,
        replaying ? null : grant,
        op,
        eventKeyIn,
        idem,
        dig,
        requestId,
      );
      return {
        status: 503,
        body: ingressDenial(
          "operation_busy",
          "Another operation on this event is still running. Retry with the same idempotency key.",
          requestId,
        ),
      };
    }
    throw err;
  }
}
