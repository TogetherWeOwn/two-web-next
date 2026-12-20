import { dbFor } from "../admin/db";
import { databaseUnavailable } from "../errors";
import { parseSeasonParam } from "../hotzones/season";
import { recordBoardView } from "../hotzones/board-log";
import { bufferedMemberHtml, memberReadBoundary } from "../member-reads";
import { memberGate } from "../profiles/routes-gate";
import type { Ctx, ProfileApp, ProfileDeps } from "../profiles/routes-shared";
import type { ProfileStores } from "../profiles/routes-stores";
import { HIDES_APPLIED } from "./gate";
import { loadEventsRanking } from "./hidden";
import { boardRows, parseActivityParam, parseScopeParam, type BoardRow } from "./members";
import { MemberBoardFilterErrorPage, MemberLeaderboardPage } from "./pages";

export const MEMBER_BOARD_PATH = "/leaderboards/members";
const BOARD_KEY = "members";

const vouch = (c: Ctx) => {
  for (const [name, value] of Object.entries(HIDES_APPLIED)) c.header(name, value);
};

export function registerMemberLeaderboardRoutes(
  app: ProfileApp,
  deps: ProfileDeps,
  { sinkFor }: Pick<ProfileStores, "sinkFor">,
) {
  const render = async (c: Ctx) => {
    const viewer = c.get("viewer");
    const session = { ...viewer, avatar: null };
    const refused = (problem: string) => {
      vouch(c);
      return bufferedMemberHtml(
        c,
        <MemberBoardFilterErrorPage session={session} problem={problem} />,
        400,
      );
    };
    const window = parseSeasonParam(c.req.query("season") ?? null);
    if (!window) return refused("Unknown season");
    const scope = parseScopeParam(c.req.query("scope") ?? null);
    if (!scope.ok) return refused(scope.message);
    const activity = parseActivityParam(c.req.query("activity") ?? null);
    if (!activity.ok) return refused(activity.message);
    const db = await dbFor(c);
    const ranked = await loadEventsRanking(
      c.env,
      db,
      window,
      activity.game,
      scope.scope,
      viewer.id,
    );
    const rows =
      ranked === null
        ? []
        : scope.scope === "relative"
          ? (ranked as BoardRow[])
          : boardRows(ranked, scope.scope, viewer.id);
    if (ranked) vouch(c);
    const season = window.label;
    c.set("boardView", {
      db,
      boardKey: BOARD_KEY,
      scope: scope.scope,
      season,
      resultCount: rows.length,
    });
    return bufferedMemberHtml(
      c,
      <MemberLeaderboardPage
        appUrl={c.env.APP_URL}
        session={{ ...viewer, avatar: null }}
        query={{ season, scope: scope.scope, activity: activity.game }}
        rows={rows}
        available={ranked !== null}
      />,
    );
  };

  const requireMember = memberGate(deps);
  app.use(MEMBER_BOARD_PATH, async (c, next) => {
    const refusal = await requireMember(c, next);
    if (refusal)
      for (const [name, value] of Object.entries(HIDES_APPLIED)) refusal.headers.set(name, value);
    return refusal;
  });
  app.use(MEMBER_BOARD_PATH, async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    await memberReadBoundary(
      c,
      {
        viewer: c.get("viewer").id,
        resource: "leaderboard",
        action: "list",
        route: "leaderboards.members",
      },
      async (entry) => {
        const sink = await sinkFor(c);
        if (!sink) throw new Error("no access-log sink");
        return sink(entry);
      },
      next,
      databaseUnavailable,
    );
    const view = c.get("boardView");
    if (!view || c.res.status !== 200) return;
    const { db, ...entry } = view;
    await recordBoardView(db, entry, undefined, c.get("requestId")).catch(() => {});
  });
  app.get(MEMBER_BOARD_PATH, render);
}
