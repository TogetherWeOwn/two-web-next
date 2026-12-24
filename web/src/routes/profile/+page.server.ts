import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { parse } from "hono/utils/cookie";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE } from "../../../../src/return-journey";
import type { PageServerLoad } from "./$types";
import { memberPageLoad } from "#lib/server/member-page.ts";
import { kitProfileDeps, resolveKitProfile } from "../../../../src/profiles/kit";
import { dbFor } from "../../../../src/admin/db";
import { readSteamNotice } from "../../../../src/steam/handler";
import { steamLinkingOrigin, steamNotices } from "../../../../src/steam/routes";
import { steamStore } from "../../../../src/steam/store";
import { ownerGamesFor } from "../../../../src/games/owner-games";

export const csr = false;

export const load: PageServerLoad = ({ locals, url, cookies, setHeaders }) =>
  memberPageLoad("/profile", locals.requestId, async () => {
    const { storeFor, statsFor, sessionSecret, overlapSelfStats } = kitProfileDeps(env);
    const outcome = await resolveKitProfile(
      {
        session: { status: locals.status ?? "unknown", session: locals.session ?? null },
        requestedId: locals.session?.userId ?? null,
        joinResult: locals.joinResult ?? null,
        url: url.href,
      },
      { store: await storeFor(), stats: (id) => statsFor(id), sessionSecret, overlapSelfStats },
    );
    if (outcome.kind === "redirect") {
      if (outcome.intendedCookie) {
        // Decode once: SvelteKit's cookies API encodes the signed value again.
        const intended = parse(outcome.intendedCookie)[LOGIN_INTENDED_COOKIE] ?? "";
        cookies.set(LOGIN_INTENDED_COOKIE, intended, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
          maxAge: intended ? JOURNEY_TTL_SECONDS : 0,
        });
      }
      setHeaders({ "cache-control": "no-store, private", vary: "Cookie" });
      redirect(302, outcome.location);
    }
    if (outcome.kind === "unavailable") error(503, "Member data is temporarily unavailable.");
    if (outcome.kind === "forbidden") error(403, "Forbidden");
    if (outcome.kind === "notFound") error(404, "Not found");
    setHeaders({ "cache-control": "private, no-store" });
    let steam;
    if (outcome.isOwner && steamLinkingOrigin(env) === url.origin) {
      const db = await dbFor({ env });
      if (!db) error(503, "Member data is temporarily unavailable.");
      const notice = await readSteamNotice(url, env.SESSION_SECRET, outcome.member.id);
      const community =
        notice === steamNotices.community_snapshots_on ||
        notice === steamNotices.community_snapshots_off ||
        notice === steamNotices.community_snapshots_unavailable;
      const store = steamStore(db);
      const link = await store.profile(outcome.member.id);
      steam = {
        link,
        communityOptOut:
          link?.communitySnapshotsOptOut ??
          (await store.communitySnapshotsOptOut(outcome.member.id)),
        canSync: Boolean(env.STEAM_WEB_API_KEY),
        notice: community ? null : notice,
        communityNotice: community ? notice : null,
      };
    }
    const games = outcome.isOwner ? await ownerGamesFor(env, outcome.member.id, url) : undefined;
    if (games === null) error(503, "Member data is temporarily unavailable.");
    if (games) setHeaders({ "x-two-profile-version": games.version });
    return {
      games,
      member: outcome.member,
      stats: outcome.stats,
      isOwner: outcome.isOwner,
      isModerator: outcome.isModerator,
      appUrl: env.APP_URL,
      joinResult: outcome.joinResult,
      sharedGames: outcome.sharedGames,
      steam,
    };
  });
