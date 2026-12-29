import { SYNC_EVENT, backoffFor } from "./constants";
import { withInternalActionDeadline } from "./internal-action-deadline";
import {
  botRefusalReason,
  queueExceptionClass,
  sanitizeQueueScope,
  terminalFailureReason,
} from "./queue-error";
import { admitRetryDelay, MAX_RETRY_DELAY_SECONDS } from "./retry-delay";
import { BotTerminalError, BotTransportError, SyncRetryPersistenceError } from "./types";
import type {
  BotClient,
  BotFailure,
  EventStore,
  SyncAttempt,
  TerminalEventStore,
  UniqueLock,
} from "./types";
import { safeRequestId } from "../request-log";
import {
  refusalRetryCode,
  syncRetryDiagnostic,
  type SyncRetryDiagnostic,
} from "./sync-retry-diagnostic";

export type Outcome =
  | { done: true }
  | { retryInSeconds: number }
  | {
      failed: string;
      definitive?: true;
      /**
       * Settlement-only redelivery: the attempt still carries terminal intent,
       * so the consumer re-runs the bounded settlement without the bot flow.
       * A still-unsettled store retries after this many seconds instead of
       * going terminal; only a committed settlement reaches the failed path.
       */
      intentRedeliveryBackoffSeconds?: number;
    };

export const uniqueKey = (eventKey: string) => `sync-event:${eventKey}`;

const LOCK_TIMEOUT_MS = 2000;
export const SYNC_CLAIM_ACTIVE_MS = 60_000;
export const PRODUCER_TIMEOUT_MS = 2000;

/**
 * Race `op` against an independent setTimeout deadline. The timer is always
 * cleared, and a late settle after the deadline wins is ignored: it can never
 * reclassify the already-disposed outcome (Promise.race stays attached to both
 * branches, so a late rejection is handled, not unhandled).
 */
export async function withProducerDeadline<T>(
  op: Promise<T>,
  ms: number = PRODUCER_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BotTransportError(`sync producer timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([op, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Producer: idempotency key minted once, here (the constructor in Laravel), and carried on every retry.
 *
 * Late settlement is best-effort: past the deadline dispatch rejects while the
 * underlying acquire/send may still be in flight. Callers that need Workers
 * lifetime for that tail (the successor path) pass `onLateSettlement` and hold
 * the received promises in their own waitUntil; callers without lifetime
 * (the web after-commit path, whose pool ends in its finally) accept that a
 * late token lingers until its TTL and a late ledger compensation stays as
 * visible phantom backlog until manual cleanup: TTL recovers the lease and
 * reconcile redispatches the sync, but neither removes an orphaned queue_jobs
 * row.
 */
export async function dispatchSyncEvent(
  queue: { send(body: unknown, opts?: { delaySeconds?: number }): Promise<unknown> },
  lock: UniqueLock,
  eventKey: string,
  idempotencyKey: string = crypto.randomUUID(),
  signal?: AbortSignal,
  requestId?: string,
  onLateSettlement?: (work: Promise<unknown>) => void,
): Promise<boolean> {
  signal?.throwIfAborted();
  const key = uniqueKey(eventKey);
  const releaseOwnLease = async (lease: string): Promise<void> => {
    let t: ReturnType<typeof setTimeout>;
    const timeout = new Promise<void>((resolve) => {
      t = setTimeout(resolve, LOCK_TIMEOUT_MS);
    });
    await Promise.race([
      Promise.resolve()
        .then(() => lock.release(key, lease))
        .catch(() => {}),
      timeout,
    ]).finally(() => clearTimeout(t));
  };
  const acquireOp = lock.acquire(key, SYNC_EVENT.uniqueForSeconds);
  let leaseToken: string | null;
  try {
    leaseToken = await withProducerDeadline(acquireOp);
  } catch (err) {
    const lateRelease = acquireOp.then(
      (late) => {
        if (typeof late === "string" && late) return releaseOwnLease(late);
      },
      () => {},
    );
    onLateSettlement?.(lateRelease);
    throw err;
  }
  if (!leaseToken) return false;
  let sendOp: Promise<unknown> | undefined;
  try {
    signal?.throwIfAborted();
    sendOp = queue.send(
      {
        kind: "sync-event",
        eventKey,
        idempotencyKey,
        leaseToken,
        requestId: safeRequestId(requestId),
      },
      { delaySeconds: SYNC_EVENT.debounceSeconds },
    );
    await withProducerDeadline(sendOp);
  } catch (err) {
    if (sendOp) {
      onLateSettlement?.(
        sendOp.then(
          () => {},
          () => {},
        ),
      );
    }
    await releaseOwnLease(leaseToken);
    throw err;
  }
  return true;
}

export function settleSyncFailure(
  events: EventStore | TerminalEventStore,
  idempotencyKey: string,
  reason: string,
): Promise<void> {
  return "atomicTerminalReason" in events
    ? events.failSync({ idempotencyKey, reason })
    : events.failSync(idempotencyKey);
}

/** Carrier tries and request tries are separate: retiring a carrier cannot resolve an ambiguous request. */
export async function handleSyncEvent(
  msg: { eventKey: string; idempotencyKey: string },
  attempts: number,
  deps: {
    bot: BotClient;
    events: EventStore;
    now?: () => Date;
    onRetryDiagnostic?: (receipt: SyncRetryDiagnostic) => void | Promise<void>;
  },
): Promise<Outcome> {
  const now = deps.now ?? (() => new Date());
  const waiting = (seconds: number = SYNC_EVENT.debounceSeconds): Outcome =>
    attempts >= SYNC_EVENT.tries
      ? { failed: "waiting carrier exhausted; request remains recoverable" }
      : { retryInSeconds: seconds };
  const prepared = await deps.events.prepareSync(msg.eventKey, msg.idempotencyKey, now());
  if (!prepared) return { done: true };
  if ("waiting" in prepared) return waiting();
  const terminalIntent =
    prepared.terminalReason ??
    (prepared as unknown as { terminal_reason?: string | null }).terminal_reason ??
    null;
  if (prepared.state === "failed" && terminalIntent) {
    return {
      failed: terminalIntent,
      definitive: true,
      intentRedeliveryBackoffSeconds: backoffFor(
        SYNC_EVENT.backoffSeconds,
        Math.max(attempts, prepared.requestAttempts),
      ),
    };
  }
  if (prepared.state !== "pending") return { done: true };
  if (terminalIntent) {
    return {
      failed: terminalIntent,
      definitive: true,
      intentRedeliveryBackoffSeconds: backoffFor(
        SYNC_EVENT.backoffSeconds,
        Math.max(attempts, prepared.requestAttempts),
      ),
    };
  }
  const activeOwner = (attempt: SyncAttempt) =>
    attempt.state === "pending" &&
    attempt.idempotencyKey === msg.idempotencyKey &&
    !attempt.nextAttemptAt &&
    !!attempt.claimStartedAt &&
    now().getTime() - attempt.claimStartedAt.getTime() < SYNC_CLAIM_ACTIVE_MS;
  const retryOwner = { retryInSeconds: SYNC_EVENT.uniqueForSeconds };
  const recheckOwner = async (): Promise<Outcome> => {
    try {
      const current = await deps.events.pendingSync(msg.eventKey);
      return current && activeOwner(current) ? retryOwner : waiting();
    } catch (error) {
      console.warn("sync claim ownership read failed", { exception: queueExceptionClass(error) });
      return retryOwner;
    }
  };
  if (
    deps.events.observeActiveClaims &&
    (prepared.requestAttempts >= SYNC_EVENT.tries || attempts >= SYNC_EVENT.tries) &&
    activeOwner(prepared)
  ) {
    return retryOwner;
  }
  if (prepared.requestAttempts >= SYNC_EVENT.tries) {
    return { failed: "request retry budget exhausted; unresolved identity retained" };
  }
  if (!prepared.nextAttemptAt) return waiting(SYNC_EVENT.uniqueForSeconds);
  const remaining = Math.ceil((prepared.nextAttemptAt.getTime() - now().getTime()) / 1000);
  if (remaining > 0) return waiting(Math.min(remaining, MAX_RETRY_DELAY_SECONDS));
  if (deps.events.observeActiveClaims && attempts > SYNC_EVENT.tries) return recheckOwner();
  const claimedAt = now();
  const attempt = await deps.events.claimSync(prepared, claimedAt);
  if (!attempt) {
    return deps.events.observeActiveClaims && attempts >= SYNC_EVENT.tries
      ? recheckOwner()
      : waiting();
  }
  if (attempt.state !== "pending") return { done: true };
  const reportRetry = (retryClass: "BotFailure" | "BotTransportError", answer?: BotFailure) => {
    try {
      const observe = deps.onRetryDiagnostic;
      if (!observe) return;
      Promise.resolve(
        observe(
          syncRetryDiagnostic(retryClass, refusalRetryCode(answer), attempts, attempt, claimedAt),
        ),
      ).catch(() => {});
    } catch {}
  };
  let retryDeadline: Date | null | undefined;
  const retry = async (seconds: number): Promise<Outcome> => {
    const exhausted = attempt.requestAttempts >= SYNC_EVENT.tries;
    retryDeadline = exhausted ? null : new Date(now().getTime() + seconds * 1000);
    await deps.events.deferSync(attempt, retryDeadline);
    return exhausted || attempts >= SYNC_EVENT.tries
      ? { failed: "carrier exhausted; unresolved identity retained" }
      : { retryInSeconds: seconds };
  };
  const backoff = () =>
    backoffFor(SYNC_EVENT.backoffSeconds, Math.max(attempts, attempt.requestAttempts));
  try {
    if (attempt.action === "event.cancel" && attempt.discordEventId === null) {
      await deps.events.completeSync(attempt, null);
      return { done: true };
    }
    const answer = await withInternalActionDeadline(
      attempt.action === "event.cancel"
        ? deps.bot.cancelEvent(attempt.payload, msg.idempotencyKey)
        : deps.bot.upsertEvent(attempt.payload, msg.idempotencyKey),
    );
    if (!answer.ok) {
      if (!answer.retryable)
        return {
          definitive: true,
          failed: botRefusalReason(
            `${attempt.action} for ${sanitizeQueueScope(msg.eventKey)}`,
            answer.code,
          ),
        };
      reportRetry("BotFailure", answer);
      return await retry(admitRetryDelay(answer.retryAfterSeconds, backoff()));
    }
    await deps.events.completeSync(attempt, answer.discordEventId);
    return { done: true };
  } catch (e) {
    if (retryDeadline !== undefined) {
      try {
        await deps.events.deferSync(attempt, retryDeadline);
      } catch (persistenceError) {
        throw new SyncRetryPersistenceError(retryDeadline, persistenceError);
      }
      throw e;
    }
    if (e instanceof BotTerminalError) return { failed: terminalFailureReason(), definitive: true };
    if (e instanceof BotTransportError) {
      reportRetry("BotTransportError");
      return retry(backoff());
    }
    await deps.events.deferSync(
      attempt,
      attempt.requestAttempts >= SYNC_EVENT.tries
        ? null
        : new Date(now().getTime() + backoff() * 1000),
    );
    throw e;
  }
}
