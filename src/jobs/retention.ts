import type { PgTable } from "drizzle-orm/pg-core";
import type * as schema from "../db/schema";
import { JOIN_ATTEMPT_RETENTION_DAYS } from "./constants";

export const V12_EFFECTIVE_AT = new Date("2026-12-02T10:21:42Z");

export const JOIN_ATTEMPT_RETENTION_MONTHS = 13;

export function joinAttemptPruneCutoff(now: Date, effectiveAt: Date | undefined): Date {
  const legacyCutoff = new Date(now.getTime() - JOIN_ATTEMPT_RETENTION_DAYS * 86_400_000);
  return v12PruneCutoff(now, legacyCutoff, JOIN_ATTEMPT_RETENTION_MONTHS, effectiveAt);
}

export function subtractUtcMonths(now: Date, months: number): Date {
  const result = new Date(now);
  result.setUTCMonth(result.getUTCMonth() - months + 1, 0);
  result.setUTCDate(Math.min(now.getUTCDate(), result.getUTCDate()));
  return result;
}

export const GAME_REVIEW_RETENTION_MONTHS = 36;
export const ACCOUNT_GAME_RETENTION_MONTHS = 12;

export function v12PruneCutoff(
  now: Date,
  oldCutoff: Date,
  months: number,
  effectiveAt: Date | undefined,
): Date {
  if (effectiveAt === undefined) return oldCutoff;

  const newCutoff = subtractUtcMonths(now, months);

  return new Date(
    Math.max(Math.min(oldCutoff.getTime(), effectiveAt.getTime()), newCutoff.getTime()),
  );
}

type MemberTable = {
  [Name in keyof typeof schema]: (typeof schema)[Name] extends PgTable
    ? keyof (typeof schema)[Name]["$inferSelect"] & ("memberId" | "reporterId") extends never
      ? never
      : (typeof schema)[Name]["_"]["name"]
    : never;
}[keyof typeof schema];

/**
 * What one daily prune does to the row that test/member-inactivity.test.ts seeds in each account
 * table, long after the member's last sign-in. Other rows can differ, such as ignored games and
 * hidden reviews. docs/retention-ledger.md holds the whole policy.
 * A new table is "deleted". Add its delete to pgPruneStores in src/jobs/postgres.ts.
 * `kept` needs a retention decision by a person and says what ends the row instead.
 */
export const AFTER_INACTIVITY = {
  member_game_lists: "deleted",
  member_game_editions: "deleted",
  member_alert_emails: "deleted",
  game_review_reports: "deleted",
  game_reviews: {
    kept: "A visible review has no age limit. Its author, a deletion request, the catalog or erasure ends it. A hidden review is deleted 36 months after it was hidden.",
  },
  member_steam_links: { kept: "A verified Steam ID has no age limit. Unlink or erasure ends it." },
  member_steam_games: {
    kept: "The library has no age limit. A sync replaces it. Opt-out, unlink or erasure ends it.",
  },
  member_steam_link_requests: {
    kept: "The daily prune skips it. Each new link start deletes up to 100 expired requests. Completion, unlink or erasure also ends it.",
  },
} satisfies Record<MemberTable, "deleted" | { kept: string }>;
