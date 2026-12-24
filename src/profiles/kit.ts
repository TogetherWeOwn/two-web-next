import { drizzle } from "drizzle-orm/postgres-js";
import { generateCookie, generateSignedCookie } from "hono/cookie";
import postgres from "postgres";
import { dbFor, type EnvWithAdminDb } from "../admin/db";
import { botDatabaseUrl, databaseOptions } from "../db/connection";
import type { Env } from "../env";
import { safeNext } from "../join/service";
import type { KitRequestSession, KitSession } from "../kit-session";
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
  requestedId: string | null;
  joinResult: JoinResult | null;
  url?: string;
};

export type KitProfileDeps = {
  store: ProfileStore | null;
  sessionSecret?: string;
  stats?: (memberId: string) => Promise<MemberStats | null>;
  overlapSelfStats?: boolean;
};

export type MemberPageRefusal =
  | { kind: "redirect"; location: string; intendedCookie?: string }
  | { kind: "unavailable" }
  | { kind: "forbidden" };

export type KitProfileOutcome =
  | MemberPageRefusal
  | { kind: "notFound" }
  | {
      kind: "ok";
      member: MemberView;
      stats: MemberStats | null;
      isOwner: boolean;
      isModerator: boolean;
      joinResult: JoinResult | null;
      sharedGames: string[];
    };

export function kitProfileDeps(env: Env) {
  const storeFor = async (): Promise<ProfileStore | null> => {
    const db = await dbFor({ env });
    return db ? createDbProfileStore(db) : null;
  };
  const statsFor = (memberId: string): Promise<MemberStats | null> =>
    memberStatsWithBudget(async (id, signal) => {
      const injected = (env as EnvWithAdminDb).ADMIN_DB;
      if (injected) return readMemberStats(injected, id, signal, undefined, readKitVoiceSeeding);
      const url = botDatabaseUrl(env);
      if (!url) return null;
      signal.throwIfAborted();
      const client = postgres(url, {
        ...databaseOptions,
        connection: { statement_timeout: MEMBER_STATS_BUDGET_MS },
      });
      return readOwnedMemberStats(drizzle(client), id, signal, undefined, readKitVoiceSeeding);
    }, memberId);
  const overlapSelfStats = !(env as EnvWithAdminDb).ADMIN_DB;
  return { storeFor, statsFor, sessionSecret: env.SESSION_SECRET, overlapSelfStats };
}

/** Pages for signed-in members: a guest signs in first and comes back to `url`. */
export async function memberPageAccess(
  { status, session }: KitRequestSession,
  url?: string,
  sessionSecret?: string,
): Promise<{ kind: "ok"; viewer: KitSession } | MemberPageRefusal> {
  if (status === "unknown") return { kind: "unavailable" };
  if (status !== "authenticated" || !session) {
    if (!url || !sessionSecret) return { kind: "redirect", location: KIT_PROFILE_LOGIN_LOCATION };
    const { pathname, search } = new URL(url);
    const dest = safeNext(pathname + search);
    const options = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const };
    const intendedCookie = dest
      ? await generateSignedCookie(LOGIN_INTENDED_COOKIE, dest, sessionSecret, {
          ...options,
          maxAge: JOURNEY_TTL_SECONDS,
        })
      : generateCookie(LOGIN_INTENDED_COOKIE, "", { ...options, maxAge: 0 });
    return { kind: "redirect", location: KIT_PROFILE_LOGIN_LOCATION, intendedCookie };
  }
  return session.member ? { kind: "ok", viewer: session } : { kind: "forbidden" };
}

export async function resolveKitProfile(
  req: KitProfileRequest,
  deps: KitProfileDeps,
): Promise<KitProfileOutcome> {
  const access = await memberPageAccess(req.session, req.url, deps.sessionSecret);
  if (access.kind !== "ok") return access;
  const { viewer } = access;
  if (!req.requestedId || !SNOWFLAKE.test(req.requestedId)) return { kind: "notFound" };
  if (!deps.store) return { kind: "unavailable" };
  const { requestedId } = req;
  const store = deps.store;
  const startStats = (id: string) => settle(async () => (deps.stats ? deps.stats(id) : null));
  const overlap = deps.overlapSelfStats === true && viewer.userId === requestedId;
  let stats = overlap ? startStats(requestedId) : undefined;
  const joined = viewer.userId !== requestedId ? store.findWithViewerGames : undefined;
  const record = await afterSettling(
    async () =>
      joined
        ? joined.call(store, requestedId, viewer.userId)
        : { member: await store.find(requestedId), viewerGames: [] },
    stats,
  );
  const member = record?.member;
  if (!member) {
    await stats;
    declareMemberResult([]);
    return { kind: "notFound" };
  }
  stats ??= startStats(member.id);
  const isOwner = viewer.userId === member.id;
  const needsMatch = !isOwner && member.games.length > 0;
  const viewerRead =
    needsMatch && !joined ? await settle(() => store.find(viewer.userId)) : undefined;
  const statsRead = await stats;
  if (!statsRead.ok) throw statsRead.error;
  if (viewerRead && !viewerRead.ok) throw viewerRead.error;
  const viewerGames = viewerRead?.ok
    ? (viewerRead.value?.games ?? [])
    : (record?.viewerGames ?? []);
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

function settle<T>(read: () => Promise<T>): Promise<Settled<T>> {
  return new Promise<T>((resolve) => resolve(read())).then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

async function afterSettling<T>(read: () => Promise<T>, other?: Promise<unknown>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await other;
    throw error;
  }
}
