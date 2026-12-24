import type { RequestEvent } from "@sveltejs/kit";
import type { Env } from "../../../../src/env";
import { KIT_PROFILE_WRITE_ROUTE_ID } from "../../../../src/profiles/kit-write-route";
import { type KitProfileWriteDraft, writeKitProfile } from "../../../../src/profiles/kit-write";
import { renderSitePage } from "../../../../src/site-page";

async function renderProfileWriteDraft(env: Env, { status, ...draft }: KitProfileWriteDraft) {
  const body = await renderSitePage({ kind: "profile-draft", appUrl: env.APP_URL, ...draft });
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=UTF-8",
      ...(status === 503
        ? { "cache-control": "no-store, private", vary: "Accept" }
        : { "cache-control": "private, no-store" }),
    },
  });
}

export async function writeKitProfileEndpoint(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response> {
  const result = await writeKitProfile(request, env, requestId);
  return result instanceof Response ? result : renderProfileWriteDraft(env, result);
}

export async function resolveProfileWrite(
  event: RequestEvent,
  render: () => Promise<Response>,
  env: Env,
): Promise<Response> {
  if (event.request.method !== "POST" || event.route.id !== KIT_PROFILE_WRITE_ROUTE_ID) {
    return render();
  }
  return writeKitProfileEndpoint(event.request, env, event.locals.requestId);
}
