import { endpointFailure, forbiddenPageResponse } from "../error-responses";
import { negotiateErrorAccept } from "../http/accepts";
import { refusalBody } from "../json-refusal";
import { renderSitePage } from "../site-page";

/** A refused press of a profile form is a page load, so the member gets a page that says so. */
export async function profileFormRefusal(
  request: Request,
  status: 401 | 403 | 503,
): Promise<Response> {
  if (status === 403) return forbiddenPageResponse(request);
  if (status === 503) return endpointFailure(request, undefined, new Headers(), true);
  const headers = { "cache-control": "no-store, private", vary: "Accept" };
  if (negotiateErrorAccept(request.headers.get("accept")).type === "application/json")
    return Response.json(refusalBody("unauthenticated", undefined), { status, headers });
  const page = await renderSitePage({
    kind: "recovery",
    recovery: {
      title: "Your session expired",
      message:
        "Your change was not saved. Sign in again, then make the change again on your profile.",
      retryUrl: "/auth/discord?next=%2Fprofile",
      retryLabel: "Log in with Discord",
    },
  });
  return new Response(page, {
    status,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" },
  });
}
