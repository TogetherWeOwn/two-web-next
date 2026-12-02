import { dbFor } from "../admin/db";
import { admissionExceptionClass, warnAdmissionStoreFailure } from "../admission-diagnostics";
import { alertRequestError } from "../alerts";
import { isDatabaseQueryCancellation, isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import {
  BadRequestPage,
  ForbiddenPage,
  InternalErrorPage,
  OwnProfileOnlyPage,
  renderErrorDocument,
  renderNotFoundDocument,
} from "../error-pages";
import {
  endpointFailure,
  fetchUploadRefusal,
  forbiddenBody,
  isFeedErrorPath,
  nonOwnerProfileWriteBody,
  publicRateLimitResponse,
} from "../error-responses";
import { negotiateErrorAccept } from "../http/accepts";
import { limitRequestBody } from "../http/body-limit";
import { BRANDED_NOT_FOUND } from "../http/not-found";
import { decodeRouteParameter, decodeRoutePath } from "../http/path";
import { safeRequestId } from "../http/request-log";
import { readSignedSession } from "../http/session";
import { inviteDestination } from "../invite";
import { PROFILE_COPY } from "../islands/contracts-member-profile";
import { refusalBody } from "../json-refusal";
import { createRateLimitedWarn } from "../log-budget";
import { acceptsJson, isJsonMediaType, mediaType } from "../media-type";
import { cachedNotFoundSuggestions } from "../not-found-suggestions";
import { expiredWriteResponse } from "../write-recovery";
import { KIT_PROFILE_WRITE_PATH } from "./kit-write-route";
import {
  createMirroredProfileStore,
  leaderboardPreferenceMirror,
  LeaderboardSyncPending,
} from "./leaderboard-preference";
import {
  admitProfilePatch,
  type ProfileMemberAdmission,
  profileDraftValues,
  saveProfilePatch,
} from "./patch-core";
import { ProfilePage } from "./pages";
import type { ProfileFormValues } from "./presentation";
import { profileWriteThrottleFor } from "./routes-admission";
import type { ProfileDeps } from "./routes-shared";
import { profileStores } from "./routes-stores";
import type { MemberStats } from "./stats";
import type { MemberView } from "./store";

type Input = Record<string, unknown>;
type WriteDeps = Pick<ProfileDeps, "store" | "stats" | "throttle">;

export type KitProfileWriteDraft = {
  status: 422 | 503;
  member: MemberView;
  stats: MemberStats | null;
  isModerator: boolean;
  errors: Record<string, string>;
  values: ProfileFormValues;
};

const malformedLog = createRateLimitedWarn({ shedLine: "profile.write.shed" });
const privateHeaders = { "cache-control": "private, no-store" };
const errorHeaders = { "cache-control": "no-store, private", vary: "Accept" };

export const isProfileForm = (request: Request): boolean => {
  const type = mediaType(request.headers.get("content-type"));
  return type === "application/x-www-form-urlencoded" || type === "multipart/form-data";
};

function failureFields(requestId: string | undefined, err: unknown) {
  // Match the fixed built-in class only. Driver names, causes and messages
  // may contain query text or profile fields.
  return {
    exception: admissionExceptionClass(err),
    request_id: requestId,
  };
}

function alertWriteError(request: Request, requestId: string | undefined): void {
  // Keep the alert fingerprint independent of driver error content.
  alertRequestError(new Error("Profile write failed"), {
    method: request.method,
    route: KIT_PROFILE_WRITE_PATH,
    requestId,
  });
}

async function profileHtml(
  page: Parameters<typeof renderErrorDocument>[0],
  status: number,
  headers: Record<string, string>,
) {
  return new Response(await renderErrorDocument(page), {
    status,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" },
  });
}

function profileText(body: string, status: number, headers: Record<string, string>) {
  return new Response(body, {
    status,
    headers: { ...headers, "content-type": "text/plain; charset=UTF-8" },
  });
}

async function readProfileForm(request: Request): Promise<Input> {
  // Keep the original multipart boundary, and normalize only the media type.
  const type = (request.headers.get("content-type") ?? "").replace(/^[^;]+/, (value) =>
    value.toLowerCase(),
  );
  const form = await new Response(await request.arrayBuffer(), {
    headers: { "content-type": type },
  }).formData();
  const fields: Record<string, FormDataEntryValue | FormDataEntryValue[]> = Object.create(null);
  form.forEach((value, key) => {
    const previous = fields[key];
    if (Array.isArray(previous)) previous.push(value);
    else if (previous !== undefined) fields[key] = [previous, value];
    else fields[key] = key.endsWith("[]") ? [value] : value;
  });
  return { ...fields };
}

async function readFormOverride(request: Request): Promise<Input | null> {
  if (!isProfileForm(request)) return null;
  const form = await readProfileForm(request).catch(() => null);
  if (!form || form._method !== "PATCH") return null;
  const { _method, ...input } = form;
  return input;
}

export const profileDraftHeaders = (status: 422 | 503): Record<string, string> =>
  status === 503 ? { ...errorHeaders } : { ...privateHeaders };

export function renderProfileWriteDraft(env: Env, draft: KitProfileWriteDraft) {
  return profileHtml(
    <ProfilePage
      member={draft.member}
      stats={draft.stats}
      isOwner
      isModerator={draft.isModerator}
      appUrl={env.APP_URL}
      statsDraftWarning
      errors={draft.errors}
      values={draft.values}
    />,
    draft.status,
    profileDraftHeaders(draft.status),
  );
}

/** Owned route only. The Kit hook checks trusted host and same origin before
 * either entry point reaches the body cap, signed session and owner gate. */
export async function writeKitProfile(
  request: Request,
  env: Env,
  dispatchId?: string,
  deps: WriteDeps = {},
): Promise<Response | KitProfileWriteDraft> {
  const requestId = safeRequestId(dispatchId);
  const path = decodeRoutePath(new URL(request.url).pathname);
  const limited = await limitRequestBody(request, "form");
  if (!limited.ok) return fetchUploadRefusal(request, limited.status, requestId, path);
  const bounded = limited.request;
  const accept = request.headers.get("accept");
  const contentType = request.headers.get("content-type");
  const feed = isFeedErrorPath(path);
  const negotiation = negotiateErrorAccept(accept);
  const prefersHtml = negotiation.prefersHtml && !feed;
  const outage = () =>
    endpointFailure(request, env.DISCORD_INVITE_URL, requestId, new Headers(), true);
  const malformedBody = (exception: string) => {
    malformedLog.warn("profile.write.malformed_body", {
      exception,
      // Only called after the media type is admitted.
      content_type: mediaType(contentType),
      ...(requestId ? { request_id: requestId } : {}),
    });
    return fetchUploadRefusal(request, 400, requestId, path);
  };

  let isModerator = false;
  const admitMember = async (): Promise<ProfileMemberAdmission> => {
    try {
      const viewer = (await readSignedSession(bounded, env, false))?.row;
      if (!viewer) return { kind: "guest" };
      if (!viewer.member) return { kind: "forbidden" };
      isModerator = viewer.moderator;
      return { kind: "member", id: viewer.userId };
    } catch (err) {
      console.error(
        "profiles could not resolve the session; refusing.",
        failureFields(requestId, err),
      );
      return { kind: "unavailable" };
    }
  };
  const throttle = async (bucket: string) => {
    try {
      return await (deps.throttle ? deps.throttle(bucket) : profileWriteThrottleFor(env, bucket));
    } catch (err) {
      warnAdmissionStoreFailure(requestId, "profile-write", err);
      return { limited: false } as const;
    }
  };
  const admission = await admitProfilePatch(decodeRouteParameter(path.slice("/members/".length)), {
    admitMember,
    throttle,
  });
  switch (admission.kind) {
    case "guest":
      return expiredWriteResponse(bounded, path, env, requestId);
    case "forbidden":
      if (feed) return profileText("Forbidden", 403, errorHeaders);
      if (negotiation.type === "application/json") {
        return Response.json(forbiddenBody(requestId), { status: 403, headers: errorHeaders });
      }
      return profileHtml(
        <ForbiddenPage
          inviteUrl={inviteDestination(env.DISCORD_INVITE_URL)}
          supportReference={requestId}
        />,
        403,
        errorHeaders,
      );
    case "unavailable": {
      const response = await outage();
      response.headers.set("cache-control", privateHeaders["cache-control"]);
      return response;
    }
    case "limited":
      return publicRateLimitResponse(
        request,
        env.DISCORD_INVITE_URL,
        requestId,
        admission.retryAfter,
        feed ? "feed" : undefined,
      );
    case "nonOwner":
      return acceptsJson(accept)
        ? Response.json(nonOwnerProfileWriteBody(requestId), { status: 403, headers: errorHeaders })
        : profileHtml(<OwnProfileOnlyPage />, 403, errorHeaders);
  }

  const json = acceptsJson(accept);
  const form = request.method === "POST" ? await readFormOverride(bounded) : null;
  // The legacy POST gate checks the override before looking up the profile.
  if (request.method === "POST" && !form) {
    const headers = { ...privateHeaders, vary: "Accept", allow: "GET, PATCH, POST" };
    return json
      ? Response.json(refusalBody("method_not_allowed", requestId), { status: 405, headers })
      : profileText("Method Not Allowed", 405, headers);
  }

  const { storeFor, statsForEnv } = profileStores(deps);
  try {
    const mirror = deps.store ? undefined : leaderboardPreferenceMirror(env);
    const db = mirror ? await dbFor({ env }) : null;
    const store = mirror
      ? db && createMirroredProfileStore(db, mirror, requestId)
      : await storeFor({ env });
    if (!store) return outage();
    const member = await store.find(admission.id);
    if (!member || member.id !== admission.id) {
      const suggestions = await cachedNotFoundSuggestions(env, path);
      return new Response(await renderNotFoundDocument(suggestions), BRANDED_NOT_FOUND);
    }

    const isJson = !form && isJsonMediaType(contentType);
    if (!isJson && !form && !isProfileForm(bounded)) {
      const headers = { ...privateHeaders, vary: "Accept" };
      if (json) {
        return Response.json(refusalBody("unsupported_media_type", requestId), {
          status: 415,
          headers,
        });
      }
      return prefersHtml
        ? profileHtml(<BadRequestPage code="415" />, 415, headers)
        : profileText("Unsupported Media Type", 415, headers);
    }
    let input: unknown;
    try {
      input = form ?? (isJson ? await bounded.json() : await readProfileForm(bounded));
    } catch (err) {
      return malformedBody(admissionExceptionClass(err));
    }
    if (!isJson) {
      const fields = input as Input;
      if (fields.games === undefined && fields.games_text === undefined) fields.games = [];
    }

    const draft = async (
      status: KitProfileWriteDraft["status"],
      errors: Record<string, string>,
      baseline = member,
    ): Promise<KitProfileWriteDraft> => ({
      status,
      member: baseline,
      stats: await statsForEnv(env, member.id, requestId),
      isModerator,
      errors,
      values: profileDraftValues(input as Input, member),
    });

    const outcome = await saveProfilePatch(admission.id, input, store);
    if (outcome.kind === "saveFailed") {
      const { error } = outcome;
      const pending = error instanceof LeaderboardSyncPending;
      if (!pending) {
        alertWriteError(request, requestId);
        console.error("profile save failed", failureFields(requestId, error));
      }
      if (pending || isDatabaseUnavailable(error)) {
        const uncertain = isDatabaseQueryCancellation(error);
        const message = pending
          ? error.message
          : PROFILE_COPY[uncertain ? "saveUncertain" : "saveFailed"];
        if (!json)
          return await draft(
            503,
            { save: message },
            pending ? ((await store.find(admission.id)) ?? member) : member,
          );
        if (!pending && !uncertain) return outage();
        return Response.json(
          {
            error: pending ? "leaderboard_sync_pending" : "profile_save_uncertain",
            message,
            ...(requestId ? { request_id: requestId } : {}),
          },
          { status: 503, headers: errorHeaders },
        );
      }
      return prefersHtml
        ? profileHtml(
            <InternalErrorPage
              inviteUrl={inviteDestination(env.DISCORD_INVITE_URL)}
              supportReference={requestId}
            />,
            500,
            errorHeaders,
          )
        : profileText("Could not save your profile.", 500, errorHeaders);
    }
    switch (outcome.kind) {
      case "badRequest":
        return malformedBody("TypeError");
      case "invalid":
        return json
          ? Response.json(
              { ...refusalBody("invalid", requestId), fields: outcome.fields },
              { status: 422, headers: privateHeaders },
            )
          : await draft(422, outcome.fields);
      case "saved":
        return json
          ? Response.json(outcome.body, { headers: privateHeaders })
          : new Response(null, {
              status: 303,
              headers: { ...privateHeaders, location: `/members/${admission.id}` },
            });
    }
  } catch (err) {
    alertWriteError(request, requestId);
    console.error("Profile request failed; refusing contents.", failureFields(requestId, err));
    if (isDatabaseUnavailable(err)) return outage();
    return profileText("Member data is temporarily unavailable.", 503, privateHeaders);
  }
}
