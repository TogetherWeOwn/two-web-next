import type { Context } from "hono";
import { deleteCookie } from "hono/cookie";
import { serializeSigned } from "hono/utils/cookie";
import type { Db } from "./db/index";
import type { Env } from "./env";
import { alertRequestError } from "./alerts";
import {
  queueBoardView,
  recordBoardView,
  recordQueuedBoardView,
  type BoardViewEntry,
  type QueueBoardView,
  type RecordBoardView,
} from "./hotzones/board-log";
import { parseSeasonParam, type SeasonWindow } from "./hotzones/season";
import { safeNext } from "./join/service";
import { SPARKS_FILTER_ERROR } from "./leaderboards/captions";
import { HIDES_APPLIED } from "./leaderboards/gate";
import { loadEventsRanking } from "./leaderboards/hidden";
import {
  boardRows,
  parseActivityParam,
  parseScopeParam,
  type BoardRow,
  type RankedMember,
} from "./leaderboards/members";
import { loadSparksRanking } from "./leaderboards/sparks";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE } from "./return-journey";

export type MembersBoardSession = {
  status: "authenticated" | "guest" | "unknown";
  userId: string | null;
  username?: string | null;
  member: boolean;
};

export type LoadRanking = (
  db: Db | null,
  window: SeasonWindow,
  game: string | null,
  scope?: "overall" | "relative",
  viewerId?: string,
) => Promise<RankedMember[] | null>;

export type { BoardViewEntry, QueueBoardView, RecordBoardView };

export function queueMembersBoardView(
  locals: unknown,
  db: Db | null,
  entry: BoardViewEntry,
  requestId?: unknown,
): void {
  queueBoardView(locals, db, entry, requestId);
}

export async function recordQueuedMembersBoardView(
  locals: unknown,
  status: number,
  recordFn: RecordBoardView = recordBoardView,
): Promise<void> {
  return recordQueuedBoardView(locals, status, recordFn);
}

export interface MembersBoardArgs {
  env: Env;
  session: MembersBoardSession;
  boardParam?: string | null;
  seasonParam: string | null;
  scopeParam: string | null;
  activityParam: string | null;
  setHeaders: (headers: Record<string, string>) => void;
  dbForFn: (c: { env: Env }) => Promise<Db | null>;
  loadRankingFn?: LoadRanking;
  loadSparksRankingFn?: typeof loadSparksRanking;
  queueBoardViewFn?: QueueBoardView;
  url?: string;
  requestId?: string | null;
}

function branded(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export function membersGuestBounce(
  intendedCookie?: string,
): Error & { status: number; intendedCookie?: string } {
  const err = branded("Signed out", 302) as Error & {
    status: number;
    intendedCookie?: string;
  };
  if (intendedCookie !== undefined) err.intendedCookie = intendedCookie;
  return err;
}

const intendedCookieOpts = {
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "Lax",
} as const;

async function guestIntendedCookie(
  url: string | undefined,
  secret: unknown,
): Promise<string | undefined> {
  if (url === undefined) return undefined;
  if (typeof secret !== "string" || secret === "") return undefined;
  let dest: string | null = null;
  try {
    const parsed = new URL(url);
    dest = safeNext(parsed.pathname + parsed.search);
  } catch {
    dest = null;
  }
  if (dest) {
    try {
      return await serializeSigned(LOGIN_INTENDED_COOKIE, dest, secret, {
        ...intendedCookieOpts,
        maxAge: JOURNEY_TTL_SECONDS,
      });
    } catch {}
  }
  return clearIntendedCookie();
}

function clearIntendedCookie(): string {
  let cleared = "";
  deleteCookie(
    {
      req: { raw: { headers: new Headers() } },
      header: (name: string, value: string) => {
        if (name.toLowerCase() === "set-cookie") cleared = value;
      },
    } as unknown as Context,
    LOGIN_INTENDED_COOKIE,
    { ...intendedCookieOpts },
  );
  return cleared;
}

export function membersForbidden(): Error & { status: number } {
  return branded("Forbidden", 403);
}

export function membersSessionUnknown(): Error & { status: number } {
  return branded("Member data is temporarily unavailable.", 503);
}

export function membersBoardUnavailable(): Error & { status: number } {
  return branded("Member data is temporarily unavailable.", 503);
}

function reportBoardFailure(err: unknown, args: MembersBoardArgs): never {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === "number") {
    args.setHeaders({ "cache-control": "private, no-store" });
    throw err;
  }
  alertRequestError(err, {
    method: "GET",
    route: "/leaderboards/members",
    requestId: args.requestId ?? undefined,
  });
  args.setHeaders({ "cache-control": "private, no-store" });
  throw membersBoardUnavailable();
}

function refuseWithNoStore(args: MembersBoardArgs, err: Error & { status: number }): never {
  args.setHeaders({ "cache-control": "private, no-store", ...HIDES_APPLIED });
  throw err;
}

/**
 * Row as serialized to the page — and to `__data.json`, which SvelteKit
 * serves from the load's return value even with `csr = false`. Rank, display
 * name and count only, plus the server-side viewer mark: no Discord IDs ever
 * leave the load (src/leaderboards/members.ts: "Rows carry rank + display
 * name + count only").
 */
export type MembersBoardRow = Omit<BoardRow, "userId"> & { isViewer: boolean };

// Exactly one setHeaders call per served board: SvelteKit throws
// `header_already_set` on a double-set, so the binding must not set headers
// again on a throw.
export async function loadMembersBoardData(args: MembersBoardArgs): Promise<{
  sparks: boolean;
  season: string;
  scope: "overall" | "relative";
  activity: string | null;
  rows: MembersBoardRow[];
  viewerUsername: string;
  available: boolean;
  appUrl: string;
}> {
  if (args.session.status === "unknown") refuseWithNoStore(args, membersSessionUnknown());
  if (args.session.status !== "authenticated" || !args.session.userId) {
    throw membersGuestBounce(await guestIntendedCookie(args.url, args.env.SESSION_SECRET));
  }
  if (!args.session.member) refuseWithNoStore(args, membersForbidden());
  const season = parseSeasonParam(args.seasonParam);
  if (!season) refuseWithNoStore(args, branded("Unknown season", 400));
  const scope = parseScopeParam(args.scopeParam);
  if (!scope.ok) refuseWithNoStore(args, branded(scope.message, 400));
  const activity = parseActivityParam(args.activityParam);
  if (!activity.ok) refuseWithNoStore(args, branded(activity.message, 400));
  const sparks = args.boardParam === "sparks";
  if (sparks && (season.kind !== "all" || scope.scope !== "overall" || activity.game !== null)) {
    refuseWithNoStore(args, branded(SPARKS_FILTER_ERROR, 400));
  }
  let db: Db | null;
  let ranked: RankedMember[] | null;
  try {
    db = await args.dbForFn({ env: args.env });
    ranked = sparks
      ? await (args.loadSparksRankingFn ?? loadSparksRanking)(args.env, db)
      : await (args.loadRankingFn ?? ((...ranking) => loadEventsRanking(args.env, ...ranking)))(
          db,
          season,
          activity.game,
          scope.scope,
          args.session.userId,
        );
  } catch (err) {
    reportBoardFailure(err, args);
  }
  const windowed: BoardRow[] =
    ranked === null
      ? []
      : scope.scope === "relative"
        ? (ranked as BoardRow[])
        : boardRows(ranked, scope.scope, args.session.userId);
  const rows: MembersBoardRow[] = windowed.map(({ userId, rank, username, count }) => ({
    rank,
    username,
    count,
    isViewer: userId === args.session.userId,
  }));
  try {
    args.queueBoardViewFn?.(
      db,
      {
        boardKey: sparks ? "members/sparks" : "members",
        scope: scope.scope,
        season: season.label,
        resultCount: rows.length,
      },
      args.requestId,
    );
  } catch {}
  args.setHeaders({ "cache-control": "private, no-store", ...(ranked && HIDES_APPLIED) });
  return {
    sparks,
    season: season.label,
    scope: scope.scope,
    activity: activity.game,
    rows,
    viewerUsername: args.session.username ?? "",
    available: db !== null && ranked !== null,
    appUrl: args.env.APP_URL,
  };
}
