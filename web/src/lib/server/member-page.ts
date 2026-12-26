import { type Cookies, error, redirect, type RequestEvent } from "@sveltejs/kit";
import { alertRequestError } from "../../../../src/alerts";
import { signedCookiePairs } from "../../../../src/http/signed-cookie";
import type { MemberPageRefusal } from "../../../../src/profiles/kit";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE } from "../../../../src/return-journey";

const intended = new Set([LOGIN_INTENDED_COOKIE]);

export function setIntendedCookie(cookies: Cookies, header: string) {
  const value = signedCookiePairs(header, intended).get(LOGIN_INTENDED_COOKIE);
  if (value === undefined) return;
  const scope = { path: "/", secure: true, httpOnly: true, sameSite: "lax" } as const;
  if (!value) {
    cookies.delete(LOGIN_INTENDED_COOKIE, scope);
    return;
  }
  // SvelteKit encodes the value again when serializing Set-Cookie.
  cookies.set(LOGIN_INTENDED_COOKIE, decodeURIComponent(value), {
    ...scope,
    maxAge: JOURNEY_TTL_SECONDS,
  });
}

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
  if (refusal.intendedCookie) setIntendedCookie(cookies, refusal.intendedCookie);
  setHeaders({ "cache-control": "no-store, private", vary: "Cookie" });
  redirect(302, refusal.location);
}
