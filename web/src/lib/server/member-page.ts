import { error, redirect, type RequestEvent } from "@sveltejs/kit";
import { parse } from "hono/utils/cookie";
import { alertRequestError } from "../../../../src/alerts";
import type { MemberPageRefusal } from "../../../../src/profiles/kit";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE } from "../../../../src/return-journey";

/** Kit answers 500 when a load throws. A member page that cannot read its data answers 503. */
export async function memberPageLoad<T>(
  route: string,
  requestId: string | undefined,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (typeof (err as { status?: unknown } | null)?.status === "number") throw err;
    alertRequestError(err, { method: "GET", route, requestId });
    error(503, "Member data is temporarily unavailable.");
  }
}

export function refuseMemberPage(
  refusal: MemberPageRefusal,
  { cookies, setHeaders }: Pick<RequestEvent, "cookies" | "setHeaders">,
): never {
  if (refusal.kind === "forbidden") error(403, "Forbidden");
  if (refusal.kind === "unavailable") error(503, "Member data is temporarily unavailable.");
  if (refusal.intendedCookie) {
    // Decode once: SvelteKit's cookies API encodes the signed value again.
    const intended = parse(refusal.intendedCookie)[LOGIN_INTENDED_COOKIE] ?? "";
    cookies.set(LOGIN_INTENDED_COOKIE, intended, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      maxAge: intended ? JOURNEY_TTL_SECONDS : 0,
    });
  }
  setHeaders({ "cache-control": "no-store, private", vary: "Cookie" });
  redirect(302, refusal.location);
}
