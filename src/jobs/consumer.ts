import { durationSince } from "../http/request-observation";
import { alertQueueFailing } from "../alerts";
import { AlertProbeError } from "../alert-probe-error";
import { safeRequestId } from "../request-log";
import { type AnnouncementSettlement, toAnnouncementSettlement } from "./announcement-settlement";
import { handleCallInternalAction } from "./call-internal-action";
import {
  ANNOUNCEMENT_RECONCILIATION_REASON,
  CALL_INTERNAL_ACTION,
  SYNC_EVENT,
  backoffFor,
} from "./constants";
import { toQueueMessage } from "./envelope";
import { INTERNAL_ACTION_DEADLINE_MS } from "./internal-action-deadline";
import {
  type pgReconciliationStore,
  validAnnouncementIdentity,
  validAnnouncementKey,
} from "./reconciliation";
import { queueExceptionClass, sanitizeQueueScope } from "./queue-error";
import { SYNC_RETRY_PERSISTENCE_REASON, SyncRetryPersistenceError } from "./types";
import { projectSyncRetryDiagnostic, type SyncRetryDiagnostic } from "./sync-retry-diagnostic";
import { handleSyncEvent, settleSyncFailure, uniqueKey, type Outcome } from "./sync-event";
import type { BotClient, EventStore, QueueLedger, QueueMessage, UniqueLock } from "./types";

const LEDGER_TIMEOUT_MS = 2000;
const LOCK_TIMEOUT_MS = 2000;

type Msg = {
  body: unknown;
  attempts: number;
  timestamp?: Date;
  ack(): void;
  retry(o?: { delaySeconds?: number }): void;
};

const TERMINAL_SETTLEMENT_UNAVAILABLE =
  "terminal settlement unavailable; intent retained, failSync uncommitted";

const JOBS = {
  "alert-probe": { queue: "two-internal-action", job: "AlertProbe", tries: 1 },
  "sync-event": { queue: "two-sync-event", job: "SyncEventToDiscord", tries: SYNC_EVENT.tries },
  announcement: {
    queue: "two-internal-action",
    job: "CallInternalAction",
    tries: CALL_INTERNAL_ACTION.tries,
  },
  "role-assign": {
    queue: "two-internal-action",
    job: "CallInternalAction",
    tries: CALL_INTERNAL_ACTION.tries,
  },
} as const;

type QueueAttempt = { started: number; requestId?: string; probeId?: string };

function alertFailing(
  kind: QueueMessage["kind"],
  attempts: number,
  exception: string,
  attempt: QueueAttempt,
  syncRetry?: SyncRetryDiagnostic,
) {
  const j = JOBS[kind];
  alertQueueFailing({
    connection: "cloudflare-queues",
    queue: j.queue,
    job: j.job,
    attempts,
    exception,
    probeId: attempt.probeId,
    requestId: attempt.requestId,
    durationMs: durationSince(attempt.started),
    syncRetry,
  });
}

type AnnouncementStore = Pick<
  ReturnType<typeof pgReconciliationStore>,
  "claimAnnouncement" | "finishAnnouncement" | "recordAnnouncement" | "recoverAnnouncement"
>;
async function requireAnnouncementStore<T>(op: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), LEDGER_TIMEOUT_MS);
    });
    return await Promise.race([op, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function announcementPersistenceBackoff(error: unknown, attempts: number, attempt: QueueAttempt) {
  console.error("announcement reconciliation persistence failed", {
    exception: queueExceptionClass(error),
  });
  if (attempts >= CALL_INTERNAL_ACTION.tries)
    alertFailing(
      "announcement",
      attempts,
      "announcement reconciliation persistence failed",
      attempt,
    );
  return backoffFor(CALL_INTERNAL_ACTION.backoffSeconds, attempts);
}

/** Queue consumer for both queues. Terminal outcomes ack (max_retries is only a backstop). */
export async function consume(
  batch: { messages: readonly Msg[] },
  deps: {
    bot: BotClient;
    events: EventStore;
    lock: UniqueLock;
    ledger: QueueLedger;
    now?: () => Date;
    needsSync?: EventStore["needsSync"];
    dispatchPending?: (eventKey: string, signal: AbortSignal) => Promise<unknown>;
    probeEnabled?: boolean;
    announcementClaims?: AnnouncementStore;
    enqueueAnnouncementSettlement?: (body: AnnouncementSettlement) => Promise<unknown>;
  },
): Promise<void> {
  for (const m of batch.messages) {
    const started = performance.now();
    if (deps.announcementClaims && deps.enqueueAnnouncementSettlement) {
      const settlement = toAnnouncementSettlement(m.body);
      if (settlement) {
        const attempt = { requestId: settlement.requestId, started };
        try {
          const closed = await requireAnnouncementStore(
            deps.announcementClaims.recoverAnnouncement(
              settlement.idempotencyKey,
              settlement.sendAttempts,
              settlement,
              settlement.jobId ?? null,
            ),
          );
          if (closed)
            alertFailing(
              "announcement",
              settlement.sendAttempts,
              ANNOUNCEMENT_RECONCILIATION_REASON,
              attempt,
            );
        } catch (error) {
          m.retry({
            delaySeconds: announcementPersistenceBackoff(error, m.attempts, attempt),
          });
          continue;
        }
        m.ack();
        continue;
      }
    }
    const body = toQueueMessage(m.body);
    if (!body) {
      console.warn("queue malformed message discarded");
      m.ack();
      continue;
    }
    const requestId = safeRequestId(body.requestId);
    const attempt = { requestId, started };
    const jobId = typeof body.jobId === "string" ? body.jobId : null;
    const key = body.kind === "sync-event" ? uniqueKey(body.eventKey) : null;
    const ledgerWarn = (what: string) => (e: unknown) =>
      console.warn(`queue ledger ${what} failed`, { exception: queueExceptionClass(e) });
    const bounded = <T>(what: string, op: Promise<T>) => {
      let t: ReturnType<typeof setTimeout>;
      const timeout = new Promise<void>((r) => {
        t = setTimeout(() => {
          ledgerWarn(what)(new Error("timed out"));
          r();
        }, LEDGER_TIMEOUT_MS);
      });
      return Promise.race([op.catch(ledgerWarn(what)), timeout]).finally(() => clearTimeout(t));
    };
    const releaseLock = (key: string) => {
      if (body.kind !== "sync-event" || !body.leaseToken) return Promise.resolve();
      let t: ReturnType<typeof setTimeout>;
      const timeout = new Promise<void>((r) => {
        t = setTimeout(() => {
          console.warn("queue lock release timed out", { scope: sanitizeQueueScope(key) });
          r();
        }, LOCK_TIMEOUT_MS);
      });
      return Promise.race([
        deps.lock.release(key, body.leaseToken).catch((e: unknown) =>
          console.warn("queue lock release failed", {
            scope: sanitizeQueueScope(key),
            exception: queueExceptionClass(e),
          }),
        ),
        timeout,
      ]).finally(() => clearTimeout(t));
    };
    const settleAttempt = async (reason: string) => {
      if (body.kind !== "sync-event") return true;
      try {
        let t: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          t = setTimeout(() => reject(new Error("timed out")), LEDGER_TIMEOUT_MS);
        });
        // A commit after the deadline must still carry the refusal for redelivery.
        const settlement = settleSyncFailure(deps.events, body.idempotencyKey, reason);
        await Promise.race([settlement, timeout]).finally(() => clearTimeout(t));
        return true;
      } catch (e) {
        console.error("sync attempt settlement failed", { exception: queueExceptionClass(e) });
        return false;
      }
    };
    const failAttempt = async (reason: string) => {
      if (await settleAttempt(reason)) return true;
      if (jobId) await bounded("released", deps.ledger.released(jobId, deps.now?.() ?? new Date()));
      m.retry();
      return false;
    };
    const noteTerminalIntent = async (idempotencyKey: string, reason: string) => {
      const noteOp = deps.events.noteTerminalIntent;
      if (typeof noteOp !== "function") return true;
      try {
        let t: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          t = setTimeout(() => reject(new Error("timed out")), LEDGER_TIMEOUT_MS);
        });
        await Promise.race([noteOp(idempotencyKey, reason), timeout]).finally(() =>
          clearTimeout(t),
        );
        return true;
      } catch (e) {
        console.error("sync terminal intent failed", { exception: queueExceptionClass(e) });
        return false;
      }
    };
    const reopenTerminalClaim = async (eventKey: string) => {
      let t: ReturnType<typeof setTimeout>;
      const timeout = new Promise<void>((r) => {
        t = setTimeout(() => {
          console.warn("sync terminal claim reopen timed out", {
            scope: sanitizeQueueScope(uniqueKey(eventKey)),
          });
          r();
        }, LEDGER_TIMEOUT_MS);
      });
      await Promise.race([
        (async () => {
          try {
            const pending = await deps.events.pendingSync(eventKey);
            if (!pending) return;
            await deps.events.deferSync(pending, deps.now?.() ?? new Date());
          } catch (e) {
            console.warn("sync terminal claim reopen failed", {
              exception: queueExceptionClass(e),
            });
          }
        })(),
        timeout,
      ]).finally(() => clearTimeout(t));
    };
    if (jobId) await bounded("reserved", deps.ledger.reserved(jobId));

    let syncRetry: SyncRetryDiagnostic | undefined;
    const onRetryDiagnostic = (receipt: SyncRetryDiagnostic) => {
      syncRetry = receipt;
      console.warn("sync retry classified", projectSyncRetryDiagnostic(receipt));
    };
    let outcome: Outcome;
    let terminalLedgerSettled = false;

    const reportFailure = async (reason: string, context: QueueAttempt) => {
      if (jobId && !terminalLedgerSettled) {
        const failureStatus = await bounded(
          "failed",
          deps.ledger.failed(jobId, body.kind, key, reason),
        );
        // The ledger is best effort. Only a confirmed duplicate can suppress the alert.
        if (failureStatus === "duplicate") return;
      }
      alertFailing(body.kind, m.attempts, reason, context, syncRetry);
    };

    try {
      if (body.kind === "alert-probe") {
        if (deps.probeEnabled) throw new AlertProbeError(body.probeId);
        outcome = { done: true };
      } else if (body.kind === "announcement" && deps.announcementClaims) {
        const store = deps.announcementClaims;
        if (!m.timestamp) throw new Error("Missing announcement carrier timestamp");
        const { idempotencyKey: id, action } = body;
        const claim = validAnnouncementIdentity(id, action.channelKey)
          ? await requireAnnouncementStore(
              store.claimAnnouncement(id, action.channelKey, m.timestamp),
            )
          : { kind: "unavailable" as const };
        if (claim.kind === "unavailable") {
          outcome = { failed: "announcement.post carrier unavailable" };
        } else if (claim.kind === "waiting") {
          outcome = { retryInSeconds: claim.retryInSeconds };
        } else if (claim.kind === "closed") {
          outcome = { done: true };
        } else if (claim.kind === "abandoned") {
          await requireAnnouncementStore(store.recordAnnouncement(id, claim.attempts, null, jobId));
          terminalLedgerSettled = true;
          outcome = { failed: ANNOUNCEMENT_RECONCILIATION_REASON };
        } else {
          const remainingMs = claim.claimUntil.getTime() - (deps.now?.() ?? new Date()).getTime();
          if (
            claim.kind === "sending" ||
            remainingMs <= INTERNAL_ACTION_DEADLINE_MS + LEDGER_TIMEOUT_MS
          ) {
            outcome = { retryInSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
          } else {
            const result = await handleCallInternalAction(body, claim.attempts, deps.bot, true);
            if ("announcementEvidence" in result) {
              const evidence = result.announcementEvidence;
              try {
                await requireAnnouncementStore(
                  store.recordAnnouncement(id, claim.attempts, evidence, jobId),
                );
              } catch (error) {
                if (
                  deps.enqueueAnnouncementSettlement &&
                  (evidence.lastCode !== null || evidence.lastStatus !== null)
                ) {
                  try {
                    await requireAnnouncementStore(
                      deps.enqueueAnnouncementSettlement({
                        kind: "announcement-settlement",
                        idempotencyKey: id,
                        sendAttempts: claim.attempts,
                        ...(validAnnouncementKey(jobId) ? { jobId } : {}),
                        ...(requestId ? { requestId } : {}),
                        ...evidence,
                      }),
                    );
                  } catch (enqueueError) {
                    console.error("announcement settlement enqueue failed", {
                      exception: queueExceptionClass(enqueueError),
                    });
                  }
                }
                throw error;
              }
            } else {
              const settlement = "retryInSeconds" in result ? result : { ...result, jobId };
              if (
                !(await requireAnnouncementStore(
                  store.finishAnnouncement(id, claim.attempts, settlement),
                ))
              )
                throw new Error("Announcement claim changed before settlement");
            }
            terminalLedgerSettled = !("retryInSeconds" in result);
            outcome = result;
          }
        }
      } else {
        outcome =
          body.kind === "sync-event"
            ? await handleSyncEvent(body, m.attempts, {
                bot: deps.bot,
                events: deps.events,
                now: deps.now,
                onRetryDiagnostic,
              })
            : await handleCallInternalAction(body, m.attempts, deps.bot);
      }
    } catch (e) {
      if (body.kind === "announcement" && deps.announcementClaims) {
        outcome = { retryInSeconds: announcementPersistenceBackoff(e, m.attempts, attempt) };
      } else if (body.kind === "sync-event" && e instanceof SyncRetryPersistenceError) {
        console.error("sync retry result persistence failed", SYNC_RETRY_PERSISTENCE_REASON);
        const nextAttemptAt = e.nextAttemptAt;
        if (nextAttemptAt === null || m.attempts >= SYNC_EVENT.tries) {
          outcome = { failed: SYNC_RETRY_PERSISTENCE_REASON };
        } else {
          const carriedSeconds = Math.ceil(
            (nextAttemptAt.getTime() - (deps.now?.() ?? new Date()).getTime()) / 1000,
          );
          outcome = {
            retryInSeconds:
              carriedSeconds <= 0
                ? backoffFor(SYNC_EVENT.backoffSeconds, m.attempts)
                : carriedSeconds,
          };
        }
      } else {
        console.error("job threw", body.kind, { exception: queueExceptionClass(e) });
        // Laravel only fires Queue::failing once the job is out of tries; a redeliverable throw is not a failure yet.
        if (m.attempts >= JOBS[body.kind].tries) {
          await reportFailure(queueExceptionClass(e), {
            probeId: e instanceof AlertProbeError ? e.probeId : undefined,
            ...attempt,
          });
          if (body.kind === "sync-event") await releaseLock(uniqueKey(body.eventKey));
          m.ack();
        } else {
          if (jobId)
            await bounded("released", deps.ledger.released(jobId, deps.now?.() ?? new Date()));
          m.retry();
        }
        continue;
      }
    }
    if ("retryInSeconds" in outcome) {
      if (jobId)
        await bounded(
          "released",
          deps.ledger.released(
            jobId,
            new Date((deps.now?.() ?? new Date()).getTime() + outcome.retryInSeconds * 1000),
          ),
        );
      m.retry({ delaySeconds: outcome.retryInSeconds });
      continue;
    }
    if ("failed" in outcome) {
      if (body.kind === "sync-event" && outcome.definitive) {
        if (typeof outcome.intentRedeliveryBackoffSeconds === "number") {
          if (!(await settleAttempt(outcome.failed))) {
            if (m.attempts > SYNC_EVENT.tries) {
              console.error("job failed", body.kind, TERMINAL_SETTLEMENT_UNAVAILABLE);
              alertFailing(
                body.kind,
                m.attempts,
                TERMINAL_SETTLEMENT_UNAVAILABLE,
                attempt,
                syncRetry,
              );
            }
            const availableAt = new Date(
              (deps.now?.() ?? new Date()).getTime() +
                outcome.intentRedeliveryBackoffSeconds * 1000,
            );
            if (jobId) await bounded("released", deps.ledger.released(jobId, availableAt));
            m.retry({ delaySeconds: outcome.intentRedeliveryBackoffSeconds });
            continue;
          }
        } else {
          const noted = await noteTerminalIntent(body.idempotencyKey, outcome.failed);
          if (!noted) await reopenTerminalClaim(body.eventKey);
          if (!(await failAttempt(outcome.failed))) continue;
        }
      }
      console.error("job failed", body.kind, outcome.failed);
      await reportFailure(outcome.failed, attempt);
    } else if (jobId && !terminalLedgerSettled) {
      await bounded("dequeued", deps.ledger.dequeued(jobId));
    }
    if (body.kind === "sync-event") {
      await releaseLock(uniqueKey(body.eventKey));
      if ("done" in outcome && deps.dispatchPending) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            console.warn("sync successor dispatch timed out; reconcile will retry");
            resolve();
          }, LEDGER_TIMEOUT_MS);
        });
        const successor = (async () => {
          if (await (deps.needsSync?.(body.eventKey) ?? deps.events.needsSync(body.eventKey))) {
            controller.signal.throwIfAborted();
            await deps.dispatchPending!(body.eventKey, controller.signal);
          }
        })().catch((e: unknown) => {
          console.warn("sync successor dispatch failed; reconcile will retry", {
            exception: queueExceptionClass(e),
          });
        });
        await Promise.race([successor, timeout]).finally(() => clearTimeout(timer));
      }
    }
    m.ack();
  }
}
