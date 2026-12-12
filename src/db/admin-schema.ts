import { isNull, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  type AnyPgColumn,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agentEventGrants } from "./schema";

const eventsTable = pgTable(
  "events",
  {
    id: serial("id").primaryKey(),
    // External key handed to the bot (bot keeps event_key -> discord_event_id
    // forever): ULID, unique, immutable — never the autoincrement id, or a
    // shared bot edits the wrong Discord event across environments.
    eventKey: text("event_key").notNull().unique(),
    title: text("title").notNull(),
    game: text("game"),
    description: text("description"),
    accessibilityNotes: text("accessibility_notes"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    timezone: text("timezone").notNull().default("UTC"),
    location: text("location"),
    organizer_name: text("organizer_name"),
    join_url: text("join_url"),
    join_instructions: text("join_instructions"),
    capacity: integer("capacity"),
    status: text("status").notNull().default("draft"),
    discordEventId: text("discord_event_id").unique(),
    syncRevision: bigint("sync_revision", { mode: "number" }).notNull().default(1),
    syncedRevision: bigint("synced_revision", { mode: "number" }).notNull().default(0),
    discordSyncFailedAt: timestamp("discord_sync_failed_at", { withTimezone: true }),
    discordSyncFailureCode: text("discord_sync_failure_code"),
    agentGrantId: uuid("agent_grant_id")
      .unique()
      .references(() => agentEventGrants.id, { onDelete: "set null" }),
    proofMarker: text("proof_marker").unique(),
    agentVersion: integer("agent_version").notNull().default(1),
    createdBy: text("created_by"),
    rsvpOpen: boolean("rsvp_open").notNull().default(true),
    recurrenceFrequency: text("recurrence_frequency"),
    recurrenceCount: integer("recurrence_count"),
    recurrenceEndsOn: timestamp("recurrence_ends_on"),
    // The self-reference needs the column type spelled out (drizzle self-FK
    // inference cycle — tsc rejects the bare `() => events.id` form).
    parentEventId: integer("parent_event_id").references((): AnyPgColumn => eventsTable.id, {
      onDelete: "set null",
    }),
    recurrenceIndex: integer("recurrence_index"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    icsSequence: bigint("ics_sequence", { mode: "bigint" }).notNull().default(sql`0`),
  },
  (t) => [
    index("events_status_starts_at_idx").on(t.status, t.startsAt),
    index("events_parent_event_id_idx").on(t.parentEventId),
    index("events_ends_at_index").on(t.endsAt),
    index("events_starts_at_id_index").on(t.startsAt, t.id),
  ],
);

type EventSelect = Omit<
  typeof eventsTable.$inferSelect,
  "accessibilityNotes" | "organizer_name" | "join_url" | "join_instructions"
> & {
  accessibilityNotes?: string | null;
  organizer_name?: string | null;
  join_url?: string | null;
  join_instructions?: string | null;
};

export const events = eventsTable as Omit<typeof eventsTable, "$inferSelect"> & {
  readonly $inferSelect: EventSelect;
};

export const eventSyncAttempts = pgTable(
  "event_sync_attempts",
  {
    idempotencyKey: uuid("idempotency_key").primaryKey(),
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "number" }).notNull(),
    action: text("action").notNull(),
    payload: jsonb("payload").notNull(),
    mirroredAt: timestamp("mirrored_at", { withTimezone: true }).notNull(),
    state: text("state").notNull().default("pending"),
    requestAttempts: integer("request_attempts").notNull().default(0),
    claimStartedAt: timestamp("claim_started_at", { withTimezone: true }).notNull().defaultNow(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow(),
    terminalReason: text("terminal_reason"),
  },
  (t) => [
    uniqueIndex("event_sync_attempts_pending_idx").on(t.eventId).where(sql`${t.state} = 'pending'`),
  ],
);

export const featuredContents = pgTable(
  "featured_contents",
  {
    id: serial("id").primaryKey(),
    legacyId: text("legacy_id").unique(),
    title: text("title").notNull(),
    body: text("body"),
    url: text("url"),
    imageUrl: text("image_url"),
    imageAlt: text("image_alt"),
    isPublished: boolean("is_published").notNull().default(false),
    position: integer("position").notNull().default(0),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("featured_contents_published_position_idx").on(t.isPublished, t.position)],
);

export const memberDataAccessLogs = pgTable(
  "member_data_access_logs",
  {
    id: serial("id").primaryKey(),
    viewerDiscordId: text("viewer_discord_id").notNull(),
    viewerUserId: text("viewer_user_id"),
    resource: text("resource").notNull(),
    action: text("action").notNull(),
    subjectUserIds: jsonb("subject_user_ids").notNull().$type<string[]>(),
    subjectCount: integer("subject_count").notNull(),
    route: text("route"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("member_access_viewer_occurred_idx").on(t.viewerDiscordId, t.occurredAt),
    index("member_access_occurred_idx").on(t.occurredAt),
  ],
);

export const activityLog = pgTable(
  "activity_log",
  {
    id: serial("id").primaryKey(),
    logName: text("log_name").default("default"),
    description: text("description").notNull(),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    causerType: text("causer_type"),
    causerId: text("causer_id"),
    event: text("event"),
    batchUuid: uuid("batch_uuid"),
    properties: jsonb("properties").$type<Record<string, { before: unknown; after: unknown }>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [index("activity_log_log_name_idx").on(t.logName)],
);

export const rsvps = pgTable(
  "rsvps",
  {
    id: serial("id").primaryKey(),
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }),
    status: text("status").notNull(),
    syncedToDiscordAt: timestamp("synced_to_discord_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("rsvps_event_user_unique").on(t.eventId, t.userId),
    index("rsvps_user_id_idx").on(t.userId),
    index("rsvps_event_id_status_index").on(t.eventId, t.status),
    index("rsvps_unsynced_event_id_index").on(t.eventId).where(isNull(t.syncedToDiscordAt)),
  ],
);

export const eventSearchLogs = pgTable(
  "event_search_logs",
  {
    id: serial("id").primaryKey(),
    legacyId: text("legacy_id").unique(),
    normalizedQuery: text("normalized_query").notNull(),
    resultCount: integer("result_count").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("event_search_logs_zero_idx").on(t.resultCount, t.normalizedQuery),
    index("event_search_logs_occurred_at_idx").on(t.occurredAt),
  ],
);

export const boardViewLogs = pgTable(
  "board_view_logs",
  {
    id: serial("id").primaryKey(),
    normalizedBoardKey: text("normalized_board_key").notNull(),
    scope: text("scope").notNull(),
    season: text("season").notNull(),
    resultCount: integer("result_count").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("board_view_logs_board_occurred_idx").on(t.normalizedBoardKey, t.occurredAt),
    index("board_view_logs_occurred_at_idx").on(t.occurredAt),
  ],
);

export type Event = typeof events.$inferSelect;
export type NewEvent = Omit<typeof events.$inferInsert, "icsSequence">;
export type FeaturedContent = typeof featuredContents.$inferSelect;
export type NewFeaturedContent = typeof featuredContents.$inferInsert;
export type MemberDataAccessLog = typeof memberDataAccessLogs.$inferSelect;
export type RsvpRow = typeof rsvps.$inferSelect;
export type ActivityLogRow = typeof activityLog.$inferSelect;
