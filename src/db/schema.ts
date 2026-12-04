import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { games } from "./catalog-schema";

// First data slice (W3): Discord users who have signed in. Sessions stay in
// signed cookies; this table is the durable roster (member = in the TWO guild
// at last sign-in). Migrations run against agent-testdb until Neon exists (S1).
export const users = pgTable("users", {
  // Discord user id (snowflake). Stable and globally unique: natural primary key.
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  avatar: text("avatar"),
  member: boolean("member").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const memberSteamLinkRequests = pgTable("member_steam_link_requests", {
  memberId: text("member_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  stateHash: text("state_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  claimed: boolean("claimed").notNull().default(false),
});

export const memberSteamLinks = pgTable(
  "member_steam_links",
  {
    memberId: text("member_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    steamId64: text("steam_id64").notNull().unique(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
    syncOptIn: boolean("sync_opt_in").notNull().default(false),
    profilePublic: boolean("profile_public"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    syncStartedAt: timestamp("sync_started_at", { withTimezone: true }),
    syncToken: uuid("sync_token"),
  },
  (t) => [
    check(
      "member_steam_links_steam_id64_check",
      sql`${t.steamId64} ~ '^76[0-9]{15}$' AND
      ${t.steamId64} COLLATE "C" BETWEEN '76561197960265729' AND '76561202255233023'`,
    ),
    check(
      "member_steam_links_consent_check",
      sql`${t.syncOptIn} OR
      (${t.lastSyncedAt} IS NULL AND ${t.syncStartedAt} IS NULL AND ${t.syncToken} IS NULL)`,
    ),
    check(
      "member_steam_links_sync_token_check",
      sql`${t.syncToken} IS NULL OR ${t.syncStartedAt} IS NOT NULL`,
    ),
  ],
);

export const memberSteamGames = pgTable(
  "member_steam_games",
  {
    memberId: text("member_id")
      .notNull()
      .references(() => memberSteamLinks.memberId, { onDelete: "cascade" }),
    appId: bigint("app_id", { mode: "number" }).notNull(),
    playtimeMinutes: integer("playtime_minutes").notNull(),
    playtime2wMinutes: integer("playtime_2w_minutes"),
    lastPlayedAt: timestamp("last_played_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.appId] }),
    index("member_steam_games_app_id_idx").on(t.appId),
    check("member_steam_games_app_id_check", sql`${t.appId} BETWEEN 1 AND 4294967295`),
    check("member_steam_games_playtime_check", sql`${t.playtimeMinutes} >= 0`),
    check("member_steam_games_playtime_2w_check", sql`${t.playtime2wMinutes} >= 0`),
  ],
);

// A signed-in account's own wishlist and ignore list, keyed on catalog games.
// Owned games are not stored here: they come from member_steam_games.
export const memberGameLists = pgTable(
  "member_game_lists",
  {
    memberId: text("member_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    igdbId: integer("igdb_id")
      .notNull()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    list: text("list").$type<"wishlist" | "ignored">().notNull(),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    // Opt-in price alert on a wishlist entry: notify when a USD offer drops to
    // this price or below, on the channels the member chose. Null means none.
    alertBelowCents: integer("alert_below_cents"),
    alertEmail: boolean("alert_email").notNull().default(false),
    alertDiscord: boolean("alert_discord").notNull().default(false),
    alertSetAt: timestamp("alert_set_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.igdbId] }),
    index("member_game_lists_igdb_id_idx").on(t.igdbId),
    check("member_game_lists_list_check", sql`${t.list} IN ('wishlist', 'ignored')`),
    check(
      "member_game_lists_alert_check",
      // Not tied to the list, so an older Worker's list moves still succeed.
      // An alert is active only on a wishlist row set after its added_at.
      sql`CASE WHEN ${t.alertBelowCents} IS NULL
        THEN NOT (${t.alertEmail} OR ${t.alertDiscord}) AND ${t.alertSetAt} IS NULL
        ELSE ${t.alertBelowCents} BETWEEN 0 AND 100000 AND (${t.alertEmail} OR ${t.alertDiscord})
          AND ${t.alertSetAt} IS NOT NULL END`,
    ),
  ],
);

// An address belongs to one consent attempt. Replacing it retires both links.
export const memberAlertEmails = pgTable("member_alert_emails", {
  memberId: text("member_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  id: uuid("id").notNull().defaultRandom().unique(),
  address: varchar("address", { length: 254 }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
});

// Opt-in member reviews of catalog games. Writing one is the opt-in; public
// reads show visible rows without author identity. New and edited rows wait
// in `pending` for a moderator. No moderator ID is stored on the row.
export const gameReviews = pgTable(
  "game_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: text("member_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    igdbId: integer("igdb_id")
      .notNull()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    rating: smallint("rating").notNull(),
    body: text("body"),
    status: text("status").$type<"pending" | "visible" | "hidden">().notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("game_reviews_member_game").on(t.memberId, t.igdbId),
    index("game_reviews_game_status_idx").on(t.igdbId, t.status),
    index("game_reviews_queue_idx").on(t.status, t.updatedAt),
    check("game_reviews_rating_check", sql`${t.rating} BETWEEN 1 AND 5`),
    check(
      "game_reviews_body_check",
      sql`${t.body} IS NULL OR (char_length(${t.body}) <= 2000 AND ${t.body} ~ '[^[:space:]]')`,
    ),
    check("game_reviews_status_check", sql`${t.status} IN ('pending', 'visible', 'hidden')`),
  ],
);

// One report per member per review. Reports carry no free text and are deleted
// when a moderator acts on the review, the review goes, or either member is erased.
export const gameReviewReports = pgTable(
  "game_review_reports",
  {
    reviewId: uuid("review_id")
      .notNull()
      .references(() => gameReviews.id, { onDelete: "cascade" }),
    reporterId: text("reporter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").$type<"spam" | "abuse" | "spoiler" | "other">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.reviewId, t.reporterId] }),
    index("game_review_reports_reporter_idx").on(t.reporterId),
    check(
      "game_review_reports_reason_check",
      sql`${t.reason} IN ('spam', 'abuse', 'spoiler', 'other')`,
    ),
  ],
);

export const steamApiBudget = pgTable(
  "steam_api_budget",
  {
    id: boolean("id").primaryKey().default(true),
    hour: integer("hour").notNull(),
    calls: integer("calls").notNull(),
    blockedUntil: timestamp("blocked_until", { withTimezone: true }),
  },
  (t) => [
    check("steam_api_budget_singleton", sql`${t.id}`),
    check("steam_api_budget_calls_check", sql`${t.calls} BETWEEN 1 AND 3600`),
  ],
);

// Expiring Discord display cache, not canonical events, RSVP or reconciliation input.
export const discordEventSnapshots = pgTable(
  "discord_event_snapshots",
  {
    key: varchar("key", { length: 512 }).primaryKey(),
    payload: jsonb("payload"),
    succeededAt: timestamp("succeeded_at", { withTimezone: true }),
    retryAt: timestamp("retry_at", { withTimezone: true }).notNull().default(new Date(0)),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "discord_snapshot_success_pair",
      sql`(${t.payload} IS NULL) = (${t.succeededAt} IS NULL)`,
    ),
    check(
      "discord_snapshot_lease_pair",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    check(
      "discord_snapshot_payload_bound",
      sql`${t.payload} IS NULL OR CASE WHEN jsonb_typeof(${t.payload}) = 'array'
      THEN jsonb_array_length(${t.payload}) <= 100 AND octet_length(${t.payload}::text) <= 262144
      ELSE false END`,
    ),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

// W6: one row per terminal join path (ports two-web JoinController::recordAttempt, TOG-5617).
// Only the four safe columns ever reach the table: outcome, source, request_id,
// discord_id. The member OAuth token lives in the signed bot request body and the
// stack frame only — never a parameter here, so it can never end up in the row.
// The token-hygiene test (test/join.test.ts) pins this: a full join round trip
// with a known token leaves no trace of it in any table.
export const joinAttempts = pgTable(
  "join_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    // Source PK as a decimal string: no loss of legacy bigint precision.
    legacyId: text("legacy_id").unique(),
    outcome: varchar("outcome", { length: 16 }).notNull(),
    source: varchar("source", { length: 64 }),
    requestId: text("request_id"),
    discordId: text("discord_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("join_attempts_created_at_idx").on(t.createdAt),
    index("join_attempts_outcome_index").on(t.outcome),
    index("join_attempts_request_id_idx").on(t.requestId),
    index("join_attempts_discord_id_idx").on(t.discordId),
  ],
);

export type JoinAttempt = typeof joinAttempts.$inferSelect;
export type NewJoinAttempt = typeof joinAttempts.$inferInsert;

// W6: throttle hits for the join journey (ports the `throttle:10,1` middleware on
// legacy /join/discord + /join/callback). Same shape as agent_event_hits: one row
// per counted request, the budget is the rows in the last 60 s. Never holds tokens,
// user ids or anything but the bucket name — the token-hygiene scan covers it too.
export const webThrottleHits = pgTable(
  "web_throttle_hits",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    bucket: text("bucket").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("web_throttle_hits_bucket_at_idx").on(t.bucket, t.at)],
);

// W14: scoped machine ingress for agent-originated events (ports two-web TOG-5510 Gate 2).
// Grants, audits and replay keys support the shared events table (admin-schema.ts).
// The temporary agent_events table was migrated and retired by 1019_shared-agent-events.
export const agentEventGrants = pgTable(
  "agent_event_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull(),
    companyId: text("company_id").notNull(),
    guildId: text("guild_id").notNull(),
    // SHA-256 hex of the opaque credential: the credential alone identifies the grant.
    verifierHash: varchar("verifier_hash", { length: 64 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    // Legacy cutover evidence; ingress still enforces its own one-event quota.
    maxEvents: integer("max_events").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_event_grants_agent_id_idx").on(t.agentId)],
);

export const agentEventIdempotencyKeys = pgTable(
  "agent_event_idempotency_keys",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => agentEventGrants.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    payloadDigest: varchar("payload_digest", { length: 64 }).notNull(),
    status: smallint("status").notNull(),
    body: jsonb("body").notNull(),
    eventKey: varchar("event_key", { length: 26 }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // The replay store is unique on (grant, key); rows are never deleted by the request path.
  (t) => [
    unique("agent_event_idempotency_grant_key").on(t.grantId, t.key),
    // Retention prune (W13 model:prune) deletes by age; without this the daily
    // mass delete scans.
    index("agent_event_idempotency_created_at_idx").on(t.createdAt),
  ],
);

export const agentEventAudits = pgTable(
  "agent_event_audits",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    grantId: uuid("grant_id").references(() => agentEventGrants.id, { onDelete: "set null" }),
    operation: varchar("operation", { length: 32 }).notNull(),
    eventKey: varchar("event_key", { length: 26 }),
    idempotencyKey: text("idempotency_key"),
    payloadDigest: varchar("payload_digest", { length: 64 }),
    requestId: text("request_id").notNull(),
    result: varchar("result", { length: 16 }).notNull(),
    reasonCode: varchar("reason_code", { length: 64 }),
    discordEventId: text("discord_event_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("agent_event_audits_grant_created_idx").on(t.grantId, t.createdAt),
    index("agent_event_audits_event_key_idx").on(t.eventKey),
    // Retention prune (model:prune) deletes by age; without this the daily
    // mass delete scans.
    index("agent_event_audits_created_at_idx").on(t.createdAt),
  ],
);

// One row per counted (non-replay) request; the budget is the rows in the last 60 s.
export const agentEventHits = pgTable(
  "agent_event_hits",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    bucket: text("bucket").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_event_hits_bucket_at_idx").on(t.bucket, t.at)],
);

// W7: member-authored profile (ports two-web `profiles`). Split from `users` on
// purpose: `users` is overwritten from Discord on every sign-in, this row is
// written by the member and must survive that sync. user_id is the Discord
// snowflake, plain text with no FK (same reasoning as rsvps.user_id: the roster
// upsert is best-effort, so an FK would reject a legitimate save).
export const profileTableWithoutMirror = () => pgTable("profiles", profileColumns());
const profileColumns = () => ({
  userId: text("user_id").primaryKey(),
  bio: text("bio"),
  games: jsonb("games").notNull().$type<string[]>().default([]),
  timezone: text("timezone"),
  // Member-leaderboard opt-out: an opted-out member never appears in (or moves)
  // any member-rank aggregate. Default false keeps every existing row ranked.
  leaderboardOptOut: boolean("leaderboard_opt_out").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const profiles = pgTable("profiles", {
  ...profileColumns(),
  communityGameSnapshotsOptOut: boolean("community_game_snapshots_opt_out")
    .notNull()
    .default(false),
  leaderboardSync: jsonb("leaderboard_sync").$type<{
    key: string;
    optedOut: boolean;
    expiresAt: number;
    parked?: true;
  }>(),
});

export type ProfileRow = typeof profiles.$inferSelect;

// W13: ShouldBeUnique lock rows for queued jobs (Cache::lock equivalent). Acquired atomically with a
// conditional upsert that only wins over expired rows; see src/jobs/postgres.ts.
export const jobUniqueLocks = pgTable("job_unique_locks", {
  key: text("key").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  // Null only for pre-fencing leases; expiry replaces them with a new owner.
  ownerToken: uuid("owner_token"),
});

// N3 (TOG-9895): the countable queue ledger behind GET /up. Cloudflare Queues holds the
// messages but exposes no depth API on the binding, so dispatch and consume keep this
// ledger in step — the same `jobs`/`failed_jobs` pair the legacy `queue:check-depth`
// probe counted. `available_at`/`reserved_at`/`created_at` carry the exact legacy
// bucket semantics (pending/delayed/reserved/oldest-pending-age).
//
// One row per accepted transport message (keyed by the minted jobId, never the
// event key): a retry delay (up to 3600s) outlives the 300s uniqueness lock, so
// a re-dispatch while an earlier message is still live must not clobber that
// row — an upsert on the event key loses the first message's transitions and
// undercounts depth. `key` stays as a diagnostic tag (which event the row
// belongs to); dedupe of same-key dispatches is the unique lock's job, not the
// ledger's.
export const queueJobs = pgTable("queue_jobs", {
  jobId: uuid("job_id").primaryKey(),
  kind: text("kind").notNull(),
  key: text("key"),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull(),
  reservedAt: timestamp("reserved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Terminal failures, mirroring legacy `failed_jobs`: reported by /up, never thresholded.
// One outcome per dispatch jobId, not event key: transport redelivery must not
// inflate failed depth, while independent dispatches for one event remain visible.
export const queueFailedJobs = pgTable("queue_failed_jobs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  jobId: uuid("job_id").notNull().unique("queue_failed_jobs_job_id_unique"),
  kind: text("kind").notNull(),
  key: text("key"),
  reason: text("reason").notNull(),
  failedAt: timestamp("failed_at", { withTimezone: true }).notNull().defaultNow(),
});

// Session store (TOG-19721): previously runtime-DDL-only (`migrate()` in
// src/sessions.ts created this on first request, forcing the runtime role to
// hold schema CREATE). The migrate workflow owns the DDL now; the request
// path assumes the table exists. Shape is byte-identical to the retired
// runtime DDL, including the additive `status_hash` rollout column.
export const webSessions = pgTable(
  "web_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id").notNull(),
    username: text("username").notNull(),
    avatar: text("avatar"),
    member: boolean("member").notNull(),
    moderator: boolean("moderator").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    statusHash: text("status_hash"),
    // Last mid-session role recheck attempt (src/sessions.ts). Null means the
    // member/moderator bits still date from lineage start (`created_at`).
    rolesCheckedAt: timestamp("roles_checked_at", { withTimezone: true }),
  },
  (t) => [
    index("web_sessions_status_hash_idx").on(t.statusHash),
    index("web_sessions_user_id_idx").on(t.userId),
    index("web_sessions_expires_at_idx").on(t.expiresAt),
  ],
);

// OAuth journey admission (TOG-19721): same move as web_sessions —
// `migrateOAuthJourneys()` in src/oauth-journeys.ts used to self-create this
// table per request. Canonical DDL lives in the 1022 migration now.
export const webOAuthJourneys = pgTable(
  "web_oauth_journeys",
  {
    stateHash: text("state_hash").primaryKey(),
    flow: text("flow").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    check("web_oauth_journeys_flow_check", sql`${t.flow} IN ('auth', 'join')`),
    index("web_oauth_journeys_expires_at_idx").on(t.expiresAt),
  ],
);

// Immediate-predecessor grace (10s from winning rotation, bounded by original
// expiry): lets two overlapping tab requests both authenticate. One row per
// rotation, pruned to the immediate predecessor only; separate from
// web_sessions so live/revoked counts and status probing stay unchanged.
export const webSessionGrace = pgTable(
  "web_session_grace",
  {
    predecessorHash: text("predecessor_hash").primaryKey(),
    successorHash: text("successor_hash").notNull(),
    statusHash: text("status_hash").notNull(),
    userId: text("user_id").notNull(),
    username: text("username").notNull(),
    avatar: text("avatar"),
    member: boolean("member").notNull(),
    moderator: boolean("moderator").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    graceExpiresAt: timestamp("grace_expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("web_session_grace_successor_hash_idx").on(t.successorHash),
    index("web_session_grace_status_hash_idx").on(t.statusHash),
    index("web_session_grace_user_id_idx").on(t.userId),
    index("web_session_grace_grace_expires_at_idx").on(t.graceExpiresAt),
  ],
);
