// Kit read model for GET /profile and GET /members/:user.
// Framework-free so the root suite pins it without a SvelteKit transform:
// the +page.server.ts loads map these outcomes onto redirect()/error() and
// run inside the hook's memberReadResponse boundary, which audits the
// declared retrieved subject before any bytes leave.
//
// Gate order mirrors src/profiles/routes-gate.ts: the member bit is decided
// before any store read, so guests bounce, non-members 403 and outages 503
// with no declaration and no audit row. Read order mirrors
// src/profiles/routes-reads.tsx: the store declares the retrieved owner (never
// the requested id); a missing member declares the empty read and 404s.
// POST/PATCH admission is handled by the separate profile write family.
import { drizzle } from "drizzle-orm/postgres-js";
import { generateCookie, generateSignedCookie } from "hono/cookie";
import postgres from "postgres";
import { dbFor, type EnvWithAdminDb } from "../admin/db";
import { botDatabaseUrl, databaseOptions } from "../db/connection";
import type { Env } from "../env";
import { safeNext } from "../join/service";
import type { KitRequestSession } from "../kit-session";
import { declareMemberResult } from "../member-reads";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE, type JoinResult } from "../return-journey";
import { readKitVoiceSeeding } from "./kit-voice-stats";
import { SNOWFLAKE } from "./routes-shared";
import {
  MEMBER_STATS_BUDGET_MS,
  memberStatsWithBudget,
  readMemberStats,
  readOwnedMemberStats,
  visibleProfileStats,
  type MemberStats,
} from "./stats";
import { findSharedGames } from "./shared-games";
import { createDbProfileStore, type MemberView, type ProfileStore } from "./store";

export const KIT_PROFILE_LOGIN_LOCATION = "/auth/discord";

export type KitProfileRequest = {
  session: KitRequestSession;
  /** /profile passes the viewer's own id; /members/:user passes the param. */
  requestedId: string | null;
  joinResult: JoinResult | null;
  /** Full load-event URL; optional only for legacy model callers. */
  url?: string;
};

export type KitProfileDeps = {
  store: ProfileStore | null;
  sessionSecret?: string;
  /** Absent (or resolving null) hides the stats block; a read failure resolves
   * to an unavailable marker the view renders, never a refusal of the page. */
  stats?: (memberId: string) => Promise<MemberStats | null>;
  /** True only when the stats source owns its client and closes it on expiry,
   * so an expired stats read leaves no query on the audited request client.
   * Only then does a self read start stats beside the record. */
  overlapSelfStats?: boolean;
};

export type KitProfileOutcome =
  | { kind: "redirect"; location: string; intendedCookie?: string }
  | { kind: "unavailable" }
  | { kind: "forbidden" }
  | { kind: "notFound" }
  | {
      kind: "ok";
      member: MemberView;
      stats: MemberStats | null;
      isOwner: boolean;
      isModerator: boolean;
      joinResult: JoinResult | null;
      /** Member's displayed game strings the viewer also plays, in list order;
       * [] when none, including self reads. */
      sharedGames: string[];
    };

/** Production store/stats wiring for the Kit loads: the Hono resolvers' twin. */
export function kitProfileDeps(env: Env) {
  const storeFor = async (): Promise<ProfileStore | null> => {
    const db = await dbFor({ env });
    return db ? createDbProfileStore(db) : null;
  };
  const statsFor = (memberId: string): Promise<MemberStats | null> =>
    memberStatsWithBudget(async (id, signal) => {
      // Injected fixtures/clients are borrowed, never shut down by this request.
      const injected = (env as EnvWithAdminDb).ADMIN_DB;
      if (injected) return readMemberStats(injected, id, signal, undefined, readKitVoiceSeeding);
      // Bot-owned `web_v1` views live in the bot database, never the
      // web DB (same source rule as homepage counts): explicit
      // BOT_DATABASE_URL wins, else the BOT_DB Hyperdrive binding.
      const url = botDatabaseUrl(env);
      if (!url) return null;
      signal.throwIfAborted();
      // Also bound server-side execution if the connection disappears mid-query.
      const client = postgres(url, {
        ...databaseOptions,
        connection: { statement_timeout: MEMBER_STATS_BUDGET_MS },
      });
      return readOwnedMemberStats(drizzle(client), id, signal, undefined, readKitVoiceSeeding);
    }, memberId);
  // Injected fixtures share the audited client, so an expired stats query can
  // outlive the budget there; production stats own a bot-database client.
  const overlapSelfStats = !(env as EnvWithAdminDb).ADMIN_DB;
  return { storeFor, statsFor, sessionSecret: env.SESSION_SECRET, overlapSelfStats };
}

export async function resolveKitProfile(
  req: KitProfileRequest,
  deps: KitProfileDeps,
): Promise<KitProfileOutcome> {
  const { session } = req;
  // The bridge maps every store failure to unknown, never to a false logout:
  // an outage is unavailable, not a bounce and never a rendered read.
  if (session.status === "unknown") return { kind: "unavailable" };
  // Guest (missing/tampered cookie, unknown row): the Hono intended-page
  // bounce. No store read, no declaration, no audit row.
  if (session.status !== "authenticated" || !session.session) {
    // Legacy model callers have no request to remember. Real loads always
    // supply both inputs; a rejected destination clears abandoned state.
    if (!req.url || !deps.sessionSecret)
      return { kind: "redirect", location: KIT_PROFILE_LOGIN_LOCATION };
    const url = new URL(req.url);
    const dest = safeNext(url.pathname + url.search);
    const options = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const };
    const intendedCookie = dest
      ? await generateSignedCookie(LOGIN_INTENDED_COOKIE, dest, deps.sessionSecret, {
          ...options,
          maxAge: JOURNEY_TTL_SECONDS,
        })
      : generateCookie(LOGIN_INTENDED_COOKIE, "", { ...options, maxAge: 0 });
    return { kind: "redirect", location: KIT_PROFILE_LOGIN_LOCATION, intendedCookie };
  }
  const viewer = session.session;
  // Signed in but outside the guild: the Hono 403. Nothing rendered, nothing logged.
  if (!viewer.member) return { kind: "forbidden" };
  // Malformed ids never reach the store: the Hono 404 logs nothing.
  if (!req.requestedId || !SNOWFLAKE.test(req.requestedId)) return { kind: "notFound" };
  // No database: fail closed like the Hono gate's 503, with no contents.
  if (!deps.store) return { kind: "unavailable" };
  const { requestedId } = req;
  const store = deps.store;
  const startStats = (id: string) => settle(async () => (deps.stats ? deps.stats(id) : null));
  // The stats read (bot database) is a keyed member read. On a self read its
  // only subject is the viewer, whom the boundary drops from the audit, so it
  // starts beside the record. Another member's stats wait for the record, so
  // a missing member still declares only the empty read.
  const overlap = deps.overlapSelfStats === true && viewer.userId === requestedId;
  let stats = overlap ? startStats(requestedId) : undefined;
  // The store declares the retrieved owner (or the empty read for a miss);
  // a refusal propagates to the boundary, which replaces the contents, after
  // every started read settles.
  const member = await afterSettling(() => store.find(requestedId), stats);
  if (!member) {
    await stats;
    // Borrowed non-SQL stores declare retrieved keys, never the requested id.
    declareMemberResult([]);
    return { kind: "notFound" };
  }
  stats ??= startStats(member.id);
  const isOwner = viewer.userId === member.id;
  // Another member's page marks the games the viewer also plays: at most one
  // extra keyed read of the viewer's own stored row, bounded by the stored
  // list. The hook's member-read boundary filters the viewer out of the audit
  // subjects, so the access log keeps the viewed member only. Self reads skip
  // it, as do reads of a member listing no games: findSharedGames([], ...)
  // is [] for any viewer list, so the read would be pure waste and would
  // trip the single-keyed-read pins on game-less profiles. It runs while the
  // stats read is in flight.
  const needsMatch = !isOwner && member.games.length > 0;
  const viewerRead = needsMatch ? await settle(() => store.find(viewer.userId)) : undefined;
  // Both reads have settled here. A stats failure wins, as when stats ran first.
  const statsRead = await stats;
  if (!statsRead.ok) throw statsRead.error;
  if (viewerRead && !viewerRead.ok) throw viewerRead.error;
  const viewerGames = viewerRead?.ok ? (viewerRead.value?.games ?? []) : [];
  const sharedGames = needsMatch ? findSharedGames(member.games, viewerGames) : [];
  return {
    kind: "ok",
    member,
    stats: visibleProfileStats(statsRead.value, member.leaderboardOptOut),
    isOwner,
    isModerator: viewer.moderator,
    joinResult: req.joinResult,
    sharedGames,
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Starts a read now and never rejects, even on a synchronous throw, so a
 * later await sees its outcome. */
function settle<T>(read: () => Promise<T>): Promise<Settled<T>> {
  return new Promise<T>((resolve) => resolve(read())).then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

/** Rethrows a failed read only after the other started read has settled. */
async function afterSettling<T>(read: () => Promise<T>, other?: Promise<unknown>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await other;
    throw error;
  }
}
