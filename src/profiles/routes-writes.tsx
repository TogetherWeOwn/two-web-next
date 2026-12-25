import { requestBodyLimit } from "../body-limit";
import { alertRequestError, exceptionClass } from "../alerts";
import { isDatabaseQueryCancellation, isDatabaseUnavailable } from "../db/errors";
import { createRateLimitedWarn } from "../log-budget";
import { badRequest, databaseUnavailable, prefersHtmlError, varyAccept } from "../errors";
import { retireHomeGuestCache } from "../home-cache";
import {
  PROFILE_COPY,
  PROFILE_HONEY_FIELD,
  PROFILE_OPENED_AT_FIELD,
  profileTrapTripped,
} from "../islands/contracts";
import type { ProfileFormValues } from "./presentation";
import { admitWrite } from "./routes-admission";
import { memberGate } from "./routes-gate";
import type { Ctx, ProfileApp, ProfileDeps } from "./routes-shared";
import type { ProfileStores } from "./routes-stores";
import type { MemberView } from "./store";
import { requestRoute, safeRequestId } from "../request-log";
import { renderSitePage } from "../site-page";
import { jsonRefusal } from "../json-refusal";
import { acceptsJson, isJsonMediaType, mediaType } from "../media-type";
import { normalizeLeaderboardOptOut, validateProfile } from "./validation";

const WRITABLE_FIELDS = new Set([
  "bio",
  "games",
  "games_text",
  "timezone",
  "leaderboard_opt_out",
  PROFILE_HONEY_FIELD,
  PROFILE_OPENED_AT_FIELD,
]);
const UNSUPPORTED_FIELDS = "Only your bio, games, timezone and leaderboard setting can be changed.";

// Anything besides JSON or a form (including a missing Content-Type) is not a
// save body at all: Hono's parseBody answers `{}` for those, which would
// otherwise validate as a blank profile and silently wipe bio/games/timezone.
const isFormMediaType = (value: string | null | undefined): boolean => {
  const mt = mediaType(value);
  return mt === "application/x-www-form-urlencoded" || mt === "multipart/form-data";
};

const malformedLog = createRateLimitedWarn({ shedLine: "profile.write.shed" });

const draftValues = (input: Record<string, unknown>, member: MemberView): ProfileFormValues => ({
  bio: typeof input.bio === "string" ? input.bio : "",
  games_text:
    typeof input.games_text === "string"
      ? input.games_text
      : Array.isArray(input.games)
        ? input.games.filter((g): g is string => typeof g === "string").join("\n")
        : "",
  timezone: typeof input.timezone === "string" ? input.timezone : "",
  leaderboard_opt_out:
    normalizeLeaderboardOptOut(input.leaderboard_opt_out) ?? member.leaderboardOptOut ?? false,
});

export function registerWriteRoutes(
  app: ProfileApp,
  deps: ProfileDeps,
  { storeFor, statsFor }: ProfileStores,
) {
  const admit = admitWrite(deps);
  const writeGate = memberGate(deps);

  const patch = async (c: Ctx, forced?: Record<string, unknown>) => {
    const id = c.req.param("user") ?? "";
    const store = await storeFor(c);
    if (!store) return databaseUnavailable(c);
    const member = await store.find(id);
    if (!member) return c.notFound();

    let input: Record<string, unknown>;
    let isJson = false;
    try {
      if (forced) input = forced;
      else if (isJsonMediaType(c.req.header("content-type"))) {
        isJson = true;
        input = (await c.req.json()) as Record<string, unknown>;
      } else if (isFormMediaType(c.req.header("content-type"))) {
        input = { ...(await c.req.parseBody({ all: true })) };
      } else {
        c.header("cache-control", "private, no-store");
        varyAccept(c);
        if (acceptsJson(c.req.header("accept")))
          return jsonRefusal(c, "unsupported_media_type", 415);
        if (prefersHtmlError(c)) return c.html(renderSitePage({ kind: "error", code: 415 }), 415);
        return c.text("Unsupported Media Type", 415);
      }
    } catch (err) {
      const requestId = safeRequestId(c.get("requestId"));
      malformedLog.warn("profile.write.malformed_body", {
        exception: exceptionClass(err),
        content_type: mediaType(c.req.header("content-type")),
        ...(requestId ? { request_id: requestId } : {}),
      });
      return badRequest(c);
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      const requestId = safeRequestId(c.get("requestId"));
      malformedLog.warn("profile.write.malformed_body", {
        exception: "TypeError",
        content_type: mediaType(c.req.header("content-type")),
        ...(requestId ? { request_id: requestId } : {}),
      });
      return badRequest(c);
    }
    if (!isJson && input.games === undefined && input.games_text === undefined) input.games = [];

    const result = Object.keys(input).every((key) => WRITABLE_FIELDS.has(key))
      ? validateProfile(input)
      : { ok: false as const, errors: { fields: UNSUPPORTED_FIELDS } };
    if (!result.ok) {
      if (acceptsJson(c.req.header("accept"))) {
        return jsonRefusal(c, "invalid", 422, { fields: result.errors });
      }
      c.status(422);
      return c.html(
        renderSitePage({
          kind: "profile-draft",
          member,
          stats: await statsFor(c, member.id),
          isModerator: c.get("viewer").moderator,
          appUrl: c.env.APP_URL,
          errors: result.errors,
          values: draftValues(input, member),
        }),
      );
    }
    const trapped = profileTrapTripped(input, Date.now());
    try {
      // Open pages may name this member in voice. A failed save can still have changed the choice.
      if (!trapped) await store.save(id, result.attrs).finally(retireHomeGuestCache);
    } catch (err) {
      alertRequestError(err, {
        method: c.req.method,
        route: requestRoute(c),
        requestId: c.get("requestId"),
      });
      console.error("profile save failed", {
        exception: (err as Error)?.constructor?.name,
        request_id: safeRequestId(c.get("requestId")),
      });
      if (isDatabaseUnavailable(err)) {
        const uncertain = isDatabaseQueryCancellation(err);
        if (acceptsJson(c.req.header("accept"))) {
          if (!uncertain) return databaseUnavailable(c);
          c.header("cache-control", "no-store, private");
          varyAccept(c);
          const requestId = safeRequestId(c.get("requestId"));
          return c.json(
            {
              error: "profile_save_uncertain",
              message: PROFILE_COPY.saveUncertain,
              ...(requestId ? { request_id: requestId } : {}),
            },
            503,
          );
        }
        c.header("cache-control", "no-store, private");
        varyAccept(c);
        c.status(503);
        return c.html(
          renderSitePage({
            kind: "profile-draft",
            member,
            stats: await statsFor(c, member.id),
            isModerator: c.get("viewer").moderator,
            appUrl: c.env.APP_URL,
            errors: { save: uncertain ? PROFILE_COPY.saveUncertain : PROFILE_COPY.saveFailed },
            values: draftValues(input, member),
          }),
        );
      }
      c.header("cache-control", "no-store, private");
      varyAccept(c);
      if (prefersHtmlError(c)) {
        return c.html(
          renderSitePage({
            kind: "error",
            code: 500,
            supportReference: safeRequestId(c.get("requestId")),
          }),
          500,
        );
      }
      return c.text("Could not save your profile.", 500);
    }
    if (acceptsJson(c.req.header("accept"))) {
      return c.json({ saved: true, message: PROFILE_COPY.saved });
    }
    return c.redirect(`/members/${id}`, 303);
  };

  app.patch("/members/:user", requestBodyLimit("form"), writeGate, admit, (c) => patch(c));
  // Plain HTML forms cannot PATCH: the edit form posts `_method=PATCH`.
  app.post("/members/:user", requestBodyLimit("form"), writeGate, admit, async (c) => {
    if (isFormMediaType(c.req.header("content-type"))) {
      const body = await c.req.parseBody({ all: true }).catch(() => null);
      if (body && body._method === "PATCH") {
        const { _method, ...rest } = body;
        return patch(c, rest);
      }
    }
    c.header("Allow", "GET, PATCH, POST");
    varyAccept(c);
    if (acceptsJson(c.req.header("accept"))) return jsonRefusal(c, "method_not_allowed", 405);
    return c.text("Method Not Allowed", 405);
  });
}
