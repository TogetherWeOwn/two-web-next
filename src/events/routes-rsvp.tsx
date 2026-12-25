import { readSignedCookie } from "../http/signed-cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { dbFor } from "../admin/db";
import { requestBodyLimit } from "../body-limit";
import type { Session } from "../env";
import { rateLimitExceeded } from "../errors";
import { explicitMethodRefusal } from "../http/method";
import { jsonRefusal } from "../json-refusal";
import { RSVP_HONEY_FIELD, loginUrl, rsvpHoneyFilled } from "../islands/contracts";
import { renderHtmlOutcome } from "../html-outcome";
import { SESSION_COOKIE } from "../session-cookie";
import { isValidSessionToken } from "../sessions";
import { expiredWriteBounce } from "../write-recovery";
import { canonicalEventKey, eventKeyAllowed } from "./keys";
import { dispatchRsvpSync, isRsvpStatus, withdrawRsvp, writeRsvp, type RsvpAnswer } from "./rsvp";
import { resolveNativeRsvpPage, rsvpPageReturnPath } from "./reads";
import { renderSitePage } from "../site-page";
import { rsvpRefusalModelFor, rsvpRefusalOutcome } from "./rsvp-refusal";
import { body, dbUnavailableJson, type App, type Ctx, type SessionReader } from "./routes-shared";

// One answer per member per event: a singular resource. PUT 201 first / 200 re-answer,
// DELETE 204 on a real withdrawal and 404 when it deletes nothing, any other verb 405.
// A valid key in another letter case 308s to the canonical RSVP URL before any
// honeypot, session or DB read. One shared 12/min budget per member.
const rsvpBody = (a: RsvpAnswer) => ({
  data: {
    status: a.status,
    synced_to_discord_at: a.syncedToDiscordAt?.toISOString() ?? null,
    waitlist_position: a.waitlistPosition,
  },
});
const closed = (c: Ctx, why: string) =>
  c.json({ reason: "event_not_open", why, message: "This event is not taking RSVPs." }, 403);

async function member(c: Ctx, readFragmentSession: SessionReader): Promise<Session | Response> {
  const session = await readFragmentSession(c);
  if (!session) {
    const token = await readSignedCookie(c.req.raw, SESSION_COOKIE, c.env.SESSION_SECRET);
    if (isValidSessionToken(token)) return expiredWriteBounce(c, true);
    return jsonRefusal(c, "unauthenticated", 401);
  }
  if (!session.member) return jsonRefusal(c, "forbidden", 403);
  return session;
}

const putRsvp = async (
  c: Ctx,
  input: Record<string, unknown>,
  key: string,
  readFragmentSession: SessionReader,
): Promise<Response> => {
  c.header("cache-control", "private, no-store");
  const queryHoney = c.req.queries(RSVP_HONEY_FIELD);
  const bodyHoney = input[RSVP_HONEY_FIELD];
  if (rsvpHoneyFilled(queryHoney) || rsvpHoneyFilled(bodyHoney)) {
    return c.json(
      rsvpBody({
        status: isRsvpStatus(input.status) ? input.status : "going",
        syncedToDiscordAt: null,
        waitlistPosition: null,
      }),
      201,
    );
  }
  const who = await member(c, readFragmentSession);
  if (who instanceof Response) return who;
  if (!isRsvpStatus(input.status))
    return jsonRefusal(c, "invalid", 422, { fields: { status: ["status is invalid"] } });
  if (input.user_id !== undefined && String(input.user_id) !== who.id)
    return jsonRefusal(c, "forbidden", 403);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return jsonRefusal(c, "not_found", 404);
  const lookupKey = canonicalEventKey(key) ?? key;
  const db = await dbFor(c);
  if (!db) return dbUnavailableJson(c);
  const r = await writeRsvp(db, lookupKey, who.id, input.status);
  if (!r.ok) {
    if (r.reason === "limited") return rateLimitExceeded(c, r.retryAfter);
    if (r.reason === "not_found") return jsonRefusal(c, "not_found", 404);
    return closed(c, r.why);
  }
  await dispatchRsvpSync(c.env, r.eventKey, r.mirrored, c.get("requestId"));
  return c.json(rsvpBody(r.answer), r.created ? 201 : 200);
};

const deleteRsvp = async (
  c: Ctx,
  input: Record<string, unknown>,
  key: string,
  readFragmentSession: SessionReader,
): Promise<Response> => {
  c.header("cache-control", "private, no-store");
  // Both sources are evaluated independently, with ALL values preserved:
  // `query()` is first-wins, so duplicates use `queries()` — an empty query
  // value must not mask a filled sibling or a filled body decoy, and a
  // non-string body value trips like a filled string.
  const queryHoney = c.req.queries(RSVP_HONEY_FIELD);
  const bodyHoney = input[RSVP_HONEY_FIELD];
  if (rsvpHoneyFilled(queryHoney) || rsvpHoneyFilled(bodyHoney)) return c.body(null, 204);
  const who = await member(c, readFragmentSession);
  if (who instanceof Response) return who;
  const db = await dbFor(c);
  if (!db) return dbUnavailableJson(c);
  const lookupKey = canonicalEventKey(key) ?? key;
  const r = await withdrawRsvp(db, eventKeyAllowed(key, c.env.APP_URL) ? lookupKey : "", who.id);
  if (r.limited) return rateLimitExceeded(c, r.retryAfter);
  if (!r.deleted) return jsonRefusal(c, "not_found", 404);
  await dispatchRsvpSync(c.env, lookupKey, r.status, c.get("requestId"));
  return c.body(null, 204);
};

const canonicalRsvpRedirect = (c: Ctx, key: string): Response | null => {
  const canonical = canonicalEventKey(key);
  if (canonical && canonical !== key) {
    const search = new URL(c.req.url).search;
    return c.redirect(`/events/${encodeURIComponent(canonical)}/rsvp${search}`, 308);
  }
  return null;
};

export const rsvpHandlers = {
  async json(c: Ctx, key: string, readFragmentSession: SessionReader): Promise<Response> {
    const moved = canonicalRsvpRedirect(c, key);
    if (moved) return moved;
    if (c.req.method === "DELETE") {
      return deleteRsvp(c, await body(c).catch(() => ({})), key, readFragmentSession);
    }
    return putRsvp(c, await body(c), key, readFragmentSession);
  },

  async form(c: Ctx, rawKey: string, readFragmentSession: SessionReader): Promise<Response> {
    const input = await body(c);
    const response = await (input.status === "withdraw"
      ? deleteRsvp(c, input, rawKey, readFragmentSession)
      : putRsvp(c, input, rawKey, readFragmentSession));
    const key = canonicalEventKey(rawKey) ?? rawKey;
    const attendeePage = resolveNativeRsvpPage(
      new URL(c.req.url).searchParams.getAll("attendees"),
      input["attendees"],
      "attendees" in input,
    );
    const path = rsvpPageReturnPath(key, attendeePage);
    const alreadyWithdrawn = input.status === "withdraw" && response.status === 404;
    if (response.ok || alreadyWithdrawn) return c.redirect(path, 303);
    if (response.status === 401) {
      const refusal = (await response.json()) as { recovery?: string };
      return c.redirect(refusal.recovery ?? loginUrl(path), 303);
    }
    const retryAfter = response.headers.get("Retry-After");
    return renderHtmlOutcome(
      c,
      rsvpRefusalOutcome(
        rsvpRefusalModelFor({ status: response.status, retryAfter, eventKey: key, attendeePage }),
        (model) => renderSitePage({ kind: "rsvp-refusal", ...model }),
        {
          status: response.status as ContentfulStatusCode,
          ...(retryAfter ? { headers: { "Retry-After": retryAfter } } : {}),
        },
      ),
    );
  },

  refuseMethod(c: Ctx): Response {
    const { status, headers, error } = explicitMethodRefusal({
      allow: "PUT, DELETE",
      accept: c.req.header("accept"),
      vary: c.res.headers.get("Vary"),
    });
    c.header("Allow", headers.Allow);
    c.header("Vary", headers.Vary);
    return error ? jsonRefusal(c, error, status) : c.body(null, status);
  },
};

export function registerRsvpRoutes(app: App, readFragmentSession: SessionReader): void {
  app.put("/events/:key/rsvp", requestBodyLimit("action"), (c) =>
    rsvpHandlers.json(c, c.req.param("key"), readFragmentSession),
  );
  app.delete("/events/:key/rsvp", requestBodyLimit("action"), (c) =>
    rsvpHandlers.json(c, c.req.param("key"), readFragmentSession),
  );
  app.post("/e/:key/rsvp", requestBodyLimit("action"), (c) =>
    rsvpHandlers.form(c, c.req.param("key"), readFragmentSession),
  );
  app.all("/events/:key/rsvp", rsvpHandlers.refuseMethod);
}
