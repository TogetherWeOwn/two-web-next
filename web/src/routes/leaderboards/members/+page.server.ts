import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { dbFor } from "../../../../../src/admin/db";
import { alertRequestError } from "../../../../../src/alerts";
import { loadMembersBoardData, queueMembersBoardView } from "../../../../../src/kit-members";
import { HIDES_APPLIED } from "../../../../../src/leaderboards/gate";
import { JOURNEY_TTL_SECONDS } from "../../../../../src/return-journey";

export const csr = false;

export const load: PageServerLoad = async ({ url, locals, cookies, setHeaders }) => {
  try {
    return await loadMembersBoardData({
      env,
      session: {
        status: locals.status ?? "unknown",
        userId: locals.session?.userId ?? null,
        username: locals.session?.username ?? null,
        member: locals.session?.member ?? false,
      },
      boardParam: url.searchParams.get("board"),
      seasonParam: url.searchParams.get("season"),
      scopeParam: url.searchParams.get("scope"),
      activityParam: url.searchParams.get("activity"),
      setHeaders,
      dbForFn: dbFor,
      queueBoardViewFn: (db, entry, requestId) =>
        queueMembersBoardView(locals, db, entry, requestId),
      url: url.href,
      requestId: locals.requestId,
    });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const message = err instanceof Error ? err.message : "";
    if (status === 302) {
      const intendedCookie = (err as { intendedCookie?: unknown })?.intendedCookie;
      if (typeof intendedCookie === "string" && intendedCookie !== "") {
        const pair = intendedCookie.split(";")[0] ?? "";
        const eq = pair.indexOf("=");
        if (eq > 0) {
          const name = pair.slice(0, eq).trim();
          const encoded = pair.slice(eq + 1);
          if (encoded === "" || /max-age=0/i.test(intendedCookie)) {
            cookies.delete(name, {
              path: "/",
              secure: true,
              httpOnly: true,
              sameSite: "lax",
            });
          } else {
            // The serialization is encoded; cookies.set re-encodes, so decode
            // once to avoid a double-encoding the callback cannot verify.
            let value = encoded;
            try {
              value = decodeURIComponent(encoded);
            } catch {}
            cookies.set(name, value, {
              path: "/",
              secure: true,
              httpOnly: true,
              sameSite: "lax",
              maxAge: JOURNEY_TTL_SECONDS,
            });
          }
        }
      }
      setHeaders({ "cache-control": "no-store, private", vary: "Cookie", ...HIDES_APPLIED });
      redirect(302, "/auth/discord");
    }
    if (status === 403) error(403, "Forbidden");
    if (status === 400) error(400, message || "Unknown season");
    if (typeof status !== "number")
      alertRequestError(err, {
        method: "GET",
        route: "/leaderboards/members",
        requestId: locals.requestId,
      });
    error(503, "Member data is temporarily unavailable.");
  }
};
