export type EventUpsert = {
  eventKey: string;
  name: string;
  startsAt: string;
  endsAt: string | null;
  location: string;
  description: string | null;
};

export type Announcement = { channelKey: string; body: string };
export type RoleAssignment = { userId: string; roleKey: string };

export type BotFailure = {
  ok: false;
  code: string;
  status: number;
  requestId: string | null;
  message: string;
  retryable: boolean;
  retryAfterSeconds: number | null;
};
export type BotSuccess<T> = { ok: true; requestId: string | null } & T;

export class BotTransportError extends Error {}
export class BotTerminalError extends Error {}
export const SYNC_RETRY_PERSISTENCE_REASON =
  "sync retry result could not be persisted; request remains fenced";
export class SyncRetryPersistenceError extends Error {
  readonly nextAttemptAt: Date | null;
  constructor(nextAttemptAt: Date | null, cause: unknown) {
    super(SYNC_RETRY_PERSISTENCE_REASON, { cause });
    this.nextAttemptAt = nextAttemptAt;
  }
}

export interface BotClient {
  upsertEvent(
    p: EventUpsert,
    idempotencyKey: string,
  ): Promise<BotSuccess<{ discordEventId: string }> | BotFailure>;
  cancelEvent(
    p: { eventKey: string },
    idempotencyKey: string,
  ): Promise<BotSuccess<{ discordEventId: string }> | BotFailure>;
  postAnnouncement(
    a: Announcement,
    idempotencyKey: string,
  ): Promise<BotSuccess<{ messageId: string; replayed: boolean }> | BotFailure>;
  assignRole(r: RoleAssignment): Promise<BotSuccess<{ outcome: string }> | BotFailure>;
}

export type SyncAttempt = {
  idempotencyKey: string;
  eventKey: string;
  revision: number;
  mirroredAt: Date;
  state: "pending" | "succeeded" | "failed" | "obsolete";
  requestAttempts: number;
  nextAttemptAt: Date | null;
  claimStartedAt?: Date | null;
  terminalReason?: string | null;
  /**
   * Current `events.discord_event_id` at snapshot/claim time. Null means the
   * event was never mirrored to Discord; undefined is a pre-mirror snapshot
   * (hermetic doubles) and is treated as mirrored to preserve the bot path.
   */
  discordEventId?: string | null;
} & (
  | { action: "event.upsert"; payload: EventUpsert }
  | { action: "event.cancel"; payload: { eventKey: string } }
);

export type StaleEventKeysPage = { keys: string[]; deferred: number };

export interface EventStore {
  observeActiveClaims?: true;
  prepareSync(
    eventKey: string,
    idempotencyKey: string,
    mirroredAt: Date,
  ): Promise<SyncAttempt | { waiting: true } | null>;
  completeSync(attempt: SyncAttempt, discordEventId: string | null): Promise<void>;
  claimSync(attempt: SyncAttempt, now: Date): Promise<SyncAttempt | null>;
  deferSync(attempt: SyncAttempt, nextAttemptAt: Date | null): Promise<void>;
  failSync(idempotencyKey: string): Promise<void>;
  noteTerminalIntent?(idempotencyKey: string, reason: string): Promise<void>;
  needsSync(eventKey: string): Promise<boolean>;
  pendingSync(eventKey: string): Promise<SyncAttempt | null>;
  /**
   * True when the current `sync_revision` carries a `failed` (definitive
   * refusal) snapshot. `needsSync` is false for both clean and refused
   * revisions, so reconciliation must check this before treating a clean
   * read as obsolete — deleting the only ledger evidence of an event that
   * never reached Discord is forbidden (docs/runbook.md).
   */
  hasFailedSync?(eventKey: string): Promise<boolean>;
  closeFinished(now: Date): Promise<number>;
  materializeSeries(): Promise<number>;
  staleEventKeys(limit?: number, dueBefore?: Date): Promise<string[] | StaleEventKeysPage>;
}

/**
 * Query surface a single-flight job body runs on: the reserved transaction
 * client (postgres.js `TransactionSql`). Awaited tagged-template queries
 * only — the flight owns the transaction, so no nested `begin`/`reserve`/`end`
 * (postgres.js rejects `begin` on a transaction client at runtime).
 *
 * `any[]` parameters are deliberate: both the pool client and the transaction
 * client are assignable here, so bodies compile unchanged against either.
 */
export type TxClient = (strings: TemplateStringsArray, ...values: any[]) => Promise<any>;

export interface PruneIsolation {
  isolate?<T>(work: (prune: (at: Date) => Promise<number>) => Promise<T>): Promise<T>;
}

export interface AgePrunedTable extends PruneIsolation {
  pruneOlderThan(cutoff: Date): Promise<number>;
}

export interface SessionSweeper extends PruneIsolation {
  sweepExpired(now: Date): Promise<number>;
}

export type ReviewPruneTable = "hiddenReviews" | "undecidedReviewReports" | "reviewDecisions";

export interface PruneStores {
  agentEventAudits: AgePrunedTable;
  accessLog: AgePrunedTable;
  joinAttempts: AgePrunedTable;
  idempotencyKeys: AgePrunedTable;
  searchLog: AgePrunedTable;
  boardViews: AgePrunedTable;
  sessions: SessionSweeper;
  jobUniqueLocks?: SessionSweeper;
  reviewRetention?: Record<ReviewPruneTable, AgePrunedTable>;
  memberGameLists?: AgePrunedTable;
  memberAlertEmails?: AgePrunedTable;
}

export interface UniqueLock {
  acquire(key: string, ttlSeconds: number): Promise<string | null>;
  release(key: string, leaseToken: string): Promise<void>;
}

type QueueCorrelation = { requestId?: string };

export type QueueMessage = QueueCorrelation &
  (
    | {
        kind: "sync-event";
        eventKey: string;
        idempotencyKey: string;
        leaseToken?: string;
        jobId?: string;
      }
    | { kind: "announcement"; idempotencyKey: string; action: Announcement; jobId?: string }
    | { kind: "role-assign"; idempotencyKey: null; action: RoleAssignment; jobId?: string }
    | { kind: "alert-probe"; probeId?: string; jobId?: never }
  );

/**
 * N3 (TOG-9895): the countable side of the queue. Cloudflare Queues carries the
 * messages but has no depth API, so dispatch and consume mirror every message's
 * lifecycle into Postgres (`queue_jobs`/`queue_failed_jobs`) — the same
 * `jobs`/`failed_jobs` pair the legacy `queue:check-depth` probe counted.
 * Every method is best-effort from the caller's side: a ledger outage must not
 * stall job processing (the /up probe reports `unknown` for the same outage).
 */
export interface QueueLedger {
  enqueued(job: {
    jobId: string;
    kind: string;
    key: string | null;
    availableAt: Date;
  }): Promise<void>;
  reserved(jobId: string): Promise<void>;
  released(jobId: string, availableAt: Date): Promise<void>;
  dequeued(jobId: string): Promise<void>;
  failed(jobId: string, kind: string, key: string | null, reason: string): Promise<void>;
}
