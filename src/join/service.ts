import { exceedsUtf8ByteLimit } from "../http/length-limit";
import { addGuildMemberDetailed, type JoinResult } from "../discord";
import { checkWebThrottle, type ThrottleVerdict } from "../http/throttle";
import { safeRequestId } from "../request-log";
import type { Sql } from "../sessions";

export {
  THROTTLE_COUNTER_RETENTION_MINUTES,
  type ThrottleVerdict,
  WEB_THROTTLE_LOCK_TIMEOUT_MS,
} from "../http/throttle";

export const JOIN_OUTCOMES = [
  "added",
  "already_member",
  "error",
  "denied",
  "degraded",
  "rate_limited",
] as const;
export type JoinOutcome = (typeof JOIN_OUTCOMES)[number];

export const JOIN_THROTTLE_PER_MINUTE = 10;
export const JOIN_THROTTLE_BUCKET = "join";

function exceptionClass(err: unknown): string {
  return err instanceof Error
    ? err.name
    : ((err as { constructor?: { name?: string } })?.constructor?.name ?? "unknown");
}

/**
 * Legacy join_source validation (JoinController::rememberSource): starts
 * alnum, then up to 63 of [a-z0-9:_-]. Anything else leaves no trace.
 */
export function sanitizeSource(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return /^[a-z0-9][a-z0-9:_-]{0,63}$/i.test(raw) ? raw : null;
}

/**
 * Bound on a return destination (login_next / intended, explicit or
 * gate-recorded), in UTF-8 bytes. A multi-KB value risks silent cookie-cap
 * drops, and a surviving long value lands in the callback Location header —
 * so anything longer is rejected at write time (no cookie set) and at consume
 * time (fall back to the next layer, then the default landing).
 *
 * Bytes, not UTF-16 units: the cookie serializer percent-encodes every byte
 * of a multibyte character, so 512 CJK characters would still serialize past
 * the browser's 4096-byte per-cookie cap; 512 bytes stays near 1.6 KB. ASCII
 * (every gate-recorded page, which is already percent-encoded) counts one
 * byte per character.
 */
export const MAX_RETURN_DESTINATION_BYTES = 512;

/**
 * Legacy SafeRedirect::safe: the value survives only when it is a same-origin
 * path — starts with exactly one `/`, no `//`, no backslash, no scheme.
 * Hostile values leave no trace and the callback keeps the default landing.
 *
 * Control bytes (notably NUL) are rejected too: a surviving value lands in
 * the callback's Location header, where Headers.set throws on them and turns
 * an otherwise successful login into a 500.
 */
export function safeNext(raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "" || /[\s\x00-\x1f\x7f]/.test(raw)) return null;
  if (exceedsUtf8ByteLimit(raw, MAX_RETURN_DESTINATION_BYTES)) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null;
  try {
    const u = new URL(raw, "https://join.invalid");
    if (u.origin !== "https://join.invalid") return null;
  } catch {
    return null;
  }
  return raw;
}

export async function checkJoinThrottle(
  sql: Sql | null,
  bucket: string,
  max: number,
): Promise<ThrottleVerdict> {
  if (!sql) {
    const throttle = bucket.split(":", 1)[0] ?? bucket;
    console.warn("Throttle store unavailable; allowing the request.", { throttle });
  }
  return checkWebThrottle(sql, bucket, max, (failure) => {
    console.warn("Join throttle prune failed; keeping the decided verdict.", {
      exception: failure === "deadline" ? "ThrottlePruneDeadline" : exceptionClass(failure.err),
    });
  });
}

const JOIN_MIGRATION = [
  `create table if not exists join_attempts (
    id bigserial primary key,
    outcome varchar(16) not null,
    source varchar(64),
    request_id text,
    discord_id text,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists web_throttle_hits (
    id bigserial primary key,
    bucket text not null,
    at timestamptz not null default now()
  )`,
  `create index if not exists join_attempts_created_at_idx on join_attempts (created_at)`,
  `create index if not exists web_throttle_hits_bucket_at_idx on web_throttle_hits (bucket, at)`,
];

export async function migrateJoin(sql: Sql): Promise<void> {
  for (const stmt of JOIN_MIGRATION) await sql.unsafe(stmt);
}

const ATTEMPT_ANALYTICS_WAIT_MS = 2_000;

/**
 * One queryable row per terminal join path. Null store = no-op (funnel stays up).
 * Analytics must never break the join: the answer waits at most
 * ATTEMPT_ANALYTICS_WAIT_MS, independently of the transaction-local statement
 * timeout. The server cancels a slow INSERT without changing pooled settings;
 * connection/transport stalls still cannot hold the caller. A late settlement is
 * observed without replaying the write or changing the request outcome.
 * Logs only the exception class (never the message, which can quote the live
 * token or statement text) plus the validated request_id, so the line joins to
 * request logs. Absent/malformed IDs are omitted, never raw.
 */
export async function recordAttempt(
  sql: Sql | null,
  attempt: {
    outcome: JoinOutcome;
    source: string | null;
    requestId: string | null;
    discordId: string | null;
  },
): Promise<void> {
  if (!sql) return;
  const warn = (exception: string) => {
    const requestId = safeRequestId(attempt.requestId);
    console.warn("join attempt write failed", {
      exception,
      outcome: attempt.outcome,
      ...(requestId !== undefined ? { request_id: requestId } : {}),
    });
  };
  const store = sql as Sql & {
    begin?: (run: (tx: Sql) => Promise<void>) => Promise<void>;
  };
  const insert = (tx: Sql) =>
    tx`INSERT INTO join_attempts (outcome, source, request_id, discord_id)
    VALUES (${attempt.outcome}, ${attempt.source}, ${attempt.requestId}, ${attempt.discordId})`;
  const write = (async () => {
    try {
      if (store.begin) {
        await store.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = '${ATTEMPT_ANALYTICS_WAIT_MS}ms'`);
          await insert(tx);
        });
      } else {
        await insert(sql);
      }
      return null;
    } catch (err) {
      return { err };
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), ATTEMPT_ANALYTICS_WAIT_MS);
  });
  try {
    const failure = await Promise.race([write, deadline]);
    if (failure === null) return;
    warn(failure === "deadline" ? "AnalyticsWriteDeadline" : exceptionClass(failure.err));
  } finally {
    clearTimeout(timer);
  }
}

export type BotAdd = (
  guildId: string,
  userId: string,
  accessToken: string,
) => Promise<{
  result: JoinResult;
  requestId: string | null;
  retryAfter?: number;
}>;

export function liveBotAdd(botToken: string): BotAdd {
  return async (guildId, userId, accessToken) => {
    const add = await addGuildMemberDetailed(guildId, userId, accessToken, botToken);
    if (add.result !== "rate_limited" || add.retryAfter === undefined)
      return { result: add.result, requestId: null };
    return { result: add.result, requestId: null, retryAfter: add.retryAfter };
  };
}

export type JoinFinish =
  | {
      kind: "signed_in";
      outcome: JoinOutcome;
      redirect: string;
      requestId: string | null;
      discordId: string;
    }
  | {
      kind: "recoverable";
      outcome: JoinOutcome;
      requestId: string | null;
      retryAfter?: number;
    };

/**
 * The synchronous tail of the callback: one bot attempt owns the live token,
 * then the frame drops it. Outcomes mirror the legacy JoinOutcome enum:
 * added / already_member → sign in; a rate-limited bot add → recoverable
 * with the distinct `rate_limited` outcome (plus the bounded `retryAfter`
 * when the bot seam carried one); any other classified bot refusal
 * (unauthorized, forbidden, provider_outage, transport_failure, failed) or any transport
 * throw → degraded (a `retryAfter` riding on any non-rate-limited answer is
 * dropped); the callback never stores the token, never logs it, never queues it.
 */
export async function finishJoin(
  bot: BotAdd,
  guildId: string,
  userId: string,
  accessToken: string,
  next: string | null,
): Promise<JoinFinish> {
  let result: JoinResult;
  let requestId: string | null = null;
  let retryAfter: number | undefined;
  try {
    const answer = await bot(guildId, userId, accessToken);
    result = answer.result;
    requestId = answer.requestId;
    retryAfter = answer.retryAfter;
  } catch {
    return { kind: "recoverable", outcome: "degraded", requestId: null };
  }
  if (result === "rate_limited")
    return retryAfter === undefined
      ? { kind: "recoverable", outcome: "rate_limited", requestId }
      : { kind: "recoverable", outcome: "rate_limited", requestId, retryAfter };
  if (result !== "joined" && result !== "already_member")
    return { kind: "recoverable", outcome: "degraded", requestId };
  const outcome: JoinOutcome = result === "joined" ? "added" : "already_member";
  const notice = result === "joined" ? "joined" : "already_member";
  return {
    kind: "signed_in",
    outcome,
    redirect: next ?? `/?n=${notice}`,
    requestId,
    discordId: userId,
  };
}
