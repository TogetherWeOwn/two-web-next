import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { memberPageLoad, setIntendedCookie } from "#lib/server/member-page.ts";
import { kitProfileDeps, resolveKitProfile } from "../../../../../src/profiles/kit";

export const csr = false;

export const load: PageServerLoad = ({ locals, params, url, cookies, setHeaders }) =>
  memberPageLoad("/members/:user", locals.requestId, async () => {
    const { storeFor, statsFor, sessionSecret, overlapSelfStats } = kitProfileDeps(env);
    const outcome = await resolveKitProfile(
      {
        session: { status: locals.status ?? "unknown", session: locals.session ?? null },
        requestedId: params.user,
        joinResult: locals.joinResult ?? null,
        url: url.href,
      },
      { store: await storeFor(), stats: (id) => statsFor(id), sessionSecret, overlapSelfStats },
    );
    if (outcome.kind === "redirect") {
      if (outcome.intendedCookie) setIntendedCookie(cookies, outcome.intendedCookie);
      setHeaders({ "cache-control": "no-store, private", vary: "Cookie" });
      redirect(302, outcome.location);
    }
    if (outcome.kind === "unavailable") error(503, "Member data is temporarily unavailable.");
    if (outcome.kind === "forbidden") error(403, "Forbidden");
    if (outcome.kind === "notFound") error(404, "Not found");
    setHeaders({ "cache-control": "private, no-store" });
    return {
      member: outcome.member,
      stats: outcome.stats,
      isOwner: outcome.isOwner,
      isModerator: outcome.isModerator,
      appUrl: env.APP_URL,
      joinResult: outcome.joinResult,
      sharedGames: outcome.sharedGames,
    };
  });
