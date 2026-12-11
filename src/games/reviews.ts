import { and, asc, desc, eq, inArray, isNotNull, lte, or, type SQLWrapper, sql } from "drizzle-orm";
import { audit, boundModeratorWrite } from "../admin/store-shared";
import type { Db } from "../db";
import { keyedMemberRead } from "../member-reads";
import { games } from "../db/catalog-schema";
import { gameReviewReports, gameReviews } from "../db/schema";

// Opt-in member reviews. Public reads never include author identity, and the
// aggregate only counts visible reviews once there are enough of them.
export const MIN_REVIEWS_FOR_SCORE = 3;
export const PUBLIC_REVIEWS_LIMIT = 20;
export const MODERATION_QUEUE_LIMIT = 50;
export const REVIEW_REPORT_REASONS = ["spam", "abuse", "spoiler", "other"] as const;
export type ReviewReportReason = (typeof REVIEW_REPORT_REASONS)[number];
export type ReviewStatus = "pending" | "visible" | "hidden";
type Decision = Exclude<ReviewStatus, "pending">;
export type ReviewInput = { rating: number; body: string | null };

const published = and(eq(games.allowlisted, true), isNotNull(games.fetchedAt));
/** A new revision at least 1 ms past the last: moderation compares revisions to the millisecond. */
const nextRevision = sql`greatest(clock_timestamp(),
  date_trunc('milliseconds', ${gameReviews.updatedAt}) + interval '1 millisecond')`;
const gameId = (slug: string) =>
  sql`(SELECT ${games.igdbId} FROM ${games} WHERE ${games.slug} = ${slug} AND ${published})`;
const reviewedGameId = (slug: string) =>
  sql`(SELECT ${games.igdbId} FROM ${games} WHERE ${games.slug} = ${slug})`;
const deleteReview = (db: Pick<Db, "delete">, memberId: string, slug: string, requestedAt?: Date) =>
  db
    .delete(gameReviews)
    .where(
      and(
        eq(gameReviews.memberId, memberId),
        eq(gameReviews.igdbId, reviewedGameId(slug)),
        requestedAt && lte(gameReviews.createdAt, requestedAt),
      ),
    )
    .returning({ id: gameReviews.id, status: gameReviews.status });

/** Parses a member's write. The caller must have sent `consent: true`. */
export function parseReviewInput(value: unknown): ReviewInput | null {
  if (typeof value !== "object" || value === null) return null;
  const { rating, body = null, consent, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || consent !== true) return null;
  if (!Number.isInteger(rating) || (rating as number) < 1 || (rating as number) > 5) return null;
  if (body !== null && typeof body !== "string") return null;
  const text = body?.trim() || null;
  // Code points match Postgres char_length; control characters (and NUL) are refused.
  if (text && ([...text].length > 2000 || /(?![\t\n\r])\p{Cc}/u.test(text))) return null;
  return { rating: rating as number, body: text };
}

/** The game page's reviews: the public feed, plus the caller's own review only when they may write. */
export async function reviewSection(
  store: Pick<ReturnType<typeof gameReviewStore>, "publicReviews" | "memberReviews">,
  member: string | number,
  slug: string,
) {
  if (typeof member === "string") {
    return { ...(await store.memberReviews(member, slug)), writer: true };
  }
  return { ...(await store.publicReviews(slug)), writer: false, own: null };
}

function publicReviewRows(db: Db, igdbId: SQLWrapper) {
  // Window aggregates run before LIMIT, so the score always matches the full visible set.
  return db
    .select({
      id: gameReviews.id,
      rating: gameReviews.rating,
      body: gameReviews.body,
      createdAt: gameReviews.createdAt,
      total: sql<number>`count(*) OVER ()`.mapWith(Number).as("total"),
      average: sql<string>`avg(${gameReviews.rating}) OVER ()`.as("average"),
    })
    .from(gameReviews)
    .where(and(eq(gameReviews.igdbId, igdbId), eq(gameReviews.status, "visible")))
    .orderBy(desc(gameReviews.createdAt), asc(gameReviews.id))
    .limit(PUBLIC_REVIEWS_LIMIT);
}

function publicReviewFeed(rows: Awaited<ReturnType<typeof publicReviewRows>>) {
  const total = rows[0]?.total ?? 0;
  const score =
    total >= MIN_REVIEWS_FOR_SCORE
      ? { average: Math.round(Number(rows[0]!.average) * 10) / 10, count: total }
      : null;
  return { score, reviews: rows.map(({ total: _t, average: _a, ...review }) => review) };
}

function ownReviewRow(db: Db, memberId: string, igdbId: SQLWrapper) {
  return db
    .select({
      id: gameReviews.id,
      rating: gameReviews.rating,
      body: gameReviews.body,
      status: gameReviews.status,
    })
    .from(gameReviews)
    .where(and(eq(gameReviews.memberId, memberId), eq(gameReviews.igdbId, igdbId)))
    .limit(1);
}

export function gameReviewStore(db: Db) {
  return {
    /** Visible reviews and the aggregate score for one published game, from one snapshot. */
    async publicReviews(slug: string) {
      return publicReviewFeed(await publicReviewRows(db, gameId(slug)));
    },

    /** Read the visible feed and the writer's own review of the same published game. */
    async memberReviews(memberId: string, slug: string) {
      const visible = publicReviewRows(db, games.igdbId).as("visible_reviews");
      const own = ownReviewRow(db, memberId, games.igdbId).as("own_review");
      const rows = await db
        .select({
          review: {
            id: visible.id,
            rating: visible.rating,
            body: visible.body,
            createdAt: visible.createdAt,
            total: visible.total,
            average: visible.average,
          },
          own: { id: own.id, rating: own.rating, body: own.body, status: own.status },
        })
        .from(games)
        // Anchor on the game so either projection can be empty independently.
        .leftJoinLateral(visible, sql`true`)
        .leftJoinLateral(own, sql`true`)
        .where(and(eq(games.slug, slug), published))
        .orderBy(desc(visible.createdAt), asc(visible.id));
      return {
        ...publicReviewFeed(rows.flatMap(({ review }) => (review ? [review] : []))),
        own: rows[0]?.own ?? null,
      };
    },

    /** The caller's own review of a published game in any status, for their edit form only. */
    async ownReview(memberId: string, slug: string) {
      const [row] = await ownReviewRow(db, memberId, gameId(slug));
      return row ?? null;
    },

    /** Writes or replaces the caller's review. Every write waits for moderation again. */
    async save(memberId: string, slug: string, input: ReviewInput): Promise<boolean> {
      const rows = await db.execute(sql`
        INSERT INTO ${gameReviews} (member_id, igdb_id, rating, body)
        SELECT ${memberId}, g.igdb_id, ${input.rating}, ${input.body}
        FROM ${games} g WHERE g.slug = ${slug} AND g.allowlisted AND g.fetched_at IS NOT NULL
        ON CONFLICT (member_id, igdb_id) DO UPDATE
          SET rating = excluded.rating, body = excluded.body, status = 'pending',
            updated_at = ${nextRevision}
        RETURNING 1`);
      return rows.length === 1;
    },

    async remove(memberId: string, slug: string): Promise<boolean> {
      return (await deleteReview(db, memberId, slug)).length === 1;
    },

    /** Fulfils a verified support request, including for a delisted game or former member. */
    async removeForSupport(memberId: string, slug: string, requestedAt: Date, actorId: string) {
      return db.transaction(async (tx) => {
        await boundModeratorWrite(tx);
        const [deleted] = await deleteReview(tx, memberId, slug, requestedAt);
        if (!deleted) return false;
        await audit(tx, {
          subjectType: "GameReview",
          subjectId: deleted.id,
          causerId: actorId,
          // Support deletions follow the same retention window as moderation decisions.
          description: "admin.game-reviews.decide",
          properties: { status: { before: deleted.status, after: "deleted" } },
        });
        return true;
      });
    },

    /**
     * Records one report per member on another member's visible review of the named
     * game. Reports never hide a review by themselves; a moderator decides.
     */
    async report(reporterId: string, slug: string, reviewId: string, reason: ReviewReportReason) {
      // A repeat report is a no-op but still answers true for an eligible review.
      const rows = await db.execute(sql`
        WITH target AS (
          SELECT r.id FROM ${gameReviews} r
          WHERE r.id = ${reviewId} AND r.igdb_id = ${gameId(slug)}
            AND r.status = 'visible' AND r.member_id <> ${reporterId}
          FOR NO KEY UPDATE OF r SKIP LOCKED -- never waits; a locked review is not reportable
        ), added AS (
          INSERT INTO ${gameReviewReports} (review_id, reporter_id, reason)
          SELECT id, ${reporterId}, ${reason} FROM target ON CONFLICT DO NOTHING
          RETURNING review_id
        ), bumped AS ( -- a new report outdates the revision a moderator already read
          UPDATE ${gameReviews} SET updated_at = ${nextRevision}
          WHERE id IN (SELECT review_id FROM added)
        )
        SELECT 1 FROM target`);
      return rows.length === 1;
    },

    /**
     * The moderator queue, oldest revision first: pending reviews and reported visible
     * ones. Reports come back as counts per reason; neither author nor reporter is shown.
     */
    async moderationQueue() {
      const reported = sql`${gameReviews.id} IN (SELECT review_id FROM ${gameReviewReports})`;
      // One snapshot, so the reports that queued a review are the ones counted and audited.
      const read = async (tx: Db) => {
        const rows = await keyedMemberRead(() =>
          tx
            .select({
              id: gameReviews.id,
              memberId: gameReviews.memberId,
              rating: gameReviews.rating,
              body: gameReviews.body,
              status: gameReviews.status,
              updatedAt: gameReviews.updatedAt,
              slug: games.slug,
              name: games.name,
            })
            .from(gameReviews)
            .innerJoin(games, eq(games.igdbId, gameReviews.igdbId))
            .where(or(eq(gameReviews.status, "pending"), reported))
            .orderBy(asc(gameReviews.updatedAt), asc(gameReviews.id))
            .limit(MODERATION_QUEUE_LIMIT),
        );
        const ids = rows.map((row) => row.id);
        const reports = ids.length
          ? await keyedMemberRead(() =>
              tx.select().from(gameReviewReports).where(inArray(gameReviewReports.reviewId, ids)),
            )
          : [];
        return { rows, reports };
      };
      const snapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
      const { rows, reports } = await db.transaction((tx) => read(tx as never), snapshot);
      return rows.map(({ memberId: _m, updatedAt, slug, name, ...review }) => {
        const counts: Partial<Record<ReviewReportReason, number>> = {};
        for (const { reviewId, reason } of reports)
          if (reviewId === review.id) counts[reason] = (counts[reason] ?? 0) + 1;
        const revision = updatedAt.toISOString(); // a decision must name it, to the millisecond
        return { ...review, game: { slug, name }, revision, reports: counts };
      });
    },

    // Decides the revision the moderator read (`updatedAt`, to the millisecond); a
    // newer edit or decision makes it a no-op, so a retry cannot clear later reports.
    // Only a landed decision resolves the reports, with one audit row naming the moderator.
    async setStatus(reviewId: string, seen: Date, status: Decision, actorId: string) {
      return db.transaction(async (tx) => {
        await boundModeratorWrite(tx);
        const [before] = await tx
          .select({ status: gameReviews.status })
          .from(gameReviews)
          .where(
            and(
              eq(gameReviews.id, reviewId),
              sql`date_trunc('milliseconds', ${gameReviews.updatedAt}) = ${seen.toISOString()}::timestamptz`,
            ),
          )
          .for("no key update");
        if (!before) return false;
        await tx
          .update(gameReviews)
          .set({ status, updatedAt: nextRevision })
          .where(eq(gameReviews.id, reviewId));
        const resolved = await tx
          .delete(gameReviewReports)
          .where(eq(gameReviewReports.reviewId, reviewId))
          .returning({ reason: gameReviewReports.reason });
        await audit(tx, {
          subjectType: "GameReview",
          subjectId: reviewId,
          causerId: actorId,
          description: "admin.game-reviews.decide",
          properties: {
            status: { before: before.status, after: status },
            reports: { before: resolved.length, after: 0 },
          },
        });
        return true;
      });
    },
  };
}
