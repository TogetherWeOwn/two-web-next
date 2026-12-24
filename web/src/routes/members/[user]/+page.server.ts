import { error, fail, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { Actions, PageServerLoad } from "./$types";
import { memberPageLoad, refuseMemberPage } from "#lib/server/member-page.ts";
import { kitProfileDeps, resolveKitProfile } from "../../../../../src/profiles/kit";
import { writeKitProfile } from "../../../../../src/profiles/kit-write";
import { profileDraftHeaders } from "#lib/server/profile-write.ts";

export const csr = false;

export const load: PageServerLoad = ({ locals, params, url, cookies, setHeaders }) =>
  memberPageLoad("/members/:user", locals.requestId, async () => {
    const draft = locals.profileWriteDraft;
    if (draft) {
      setHeaders(profileDraftHeaders(draft.status));
      return {
        member: draft.member,
        stats: draft.stats,
        isOwner: true,
        isModerator: draft.isModerator,
        appUrl: env.APP_URL,
        joinResult: null,
        sharedGames: [],
      };
    }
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
    if (outcome.kind === "notFound") error(404, "Not found");
    if (outcome.kind !== "ok") refuseMemberPage(outcome, { cookies, setHeaders });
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

export const actions = {
  default: async ({ request, locals }) => {
    const result = await writeKitProfile(request, env, locals.requestId);
    if (result instanceof Response) {
      // Actions cannot return a raw response. The hook sends this exact wire
      // response after Kit skips the GET loads, including on auth refusals.
      locals.profileWriteResponse = result;
      redirect(303, result.headers.get("location") ?? "/profile");
    }
    locals.profileWriteDraft = result;
    return fail(result.status, { errors: result.errors, values: result.values });
  },
} satisfies Actions;
