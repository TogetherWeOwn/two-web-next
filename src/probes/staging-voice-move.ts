import type { Hono, MiddlewareHandler } from "hono";
import { requestBodyLimit } from "../body-limit";
import { send } from "../bot/client-transport";
import type { Env } from "../env";
import {
  fetchCrossOriginResponse,
  fetchUploadRefusal,
  publicRateLimitResponse,
  unhandledEndpointError,
} from "../error-responses";
import { limitRequestBody } from "../http/body-limit";
import { safeRequestId } from "../http/request-log";
import { readSession, type SessionReadMode, storeForEnv } from "../http/session";
import { signedCookiePairs, verifySignedCookie } from "../http/signed-cookie";
import { refusalBody, type RefusalCode } from "../json-refusal";
import { isJsonMediaType } from "../media-type";
import { isQaFixtureId, STAGING_APP_URL } from "../qa";
import { crossOriginRefusal } from "../same-origin";
import { SESSION_COOKIE } from "../session-cookie";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle, throttle } from "../throttle";
import { revisionReadiness } from "../up-revision";

const STAGING_BOT_ORIGIN = "https://two-bot-next-staging.5150.workers.dev";
const WORKER_VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const STAGING_VOICE_MOVE_PATH = "/__probe/voice-move";
export const STAGING_VOICE_SESSION_PATH = "/__probe/voice-move/session";
export const KIT_STAGING_VOICE_ROUTES = [
  { method: "POST", path: STAGING_VOICE_MOVE_PATH, enabled: true, reads: "public" },
  { method: "POST", path: STAGING_VOICE_SESSION_PATH, enabled: true, reads: "public" },
] as const;
type Web = { Bindings: Env };
type Receipt = Awaited<ReturnType<typeof send>>;
const SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set([SESSION_COOKIE]);
const OUTCOMES: ReadonlySet<unknown> = new Set([
  "moved",
  "already_in_room",
  "not_connected",
  "not_permitted",
  "room_full",
  "room_gone",
  "bot_not_permitted",
]);

function isMoveId(value: unknown): value is string {
  return (
    typeof value === "string" && /^[1-9][0-9]{16,19}$/.test(value) && BigInt(value) < 2n ** 64n
  );
}

function stagingVoiceFixture(env: Env) {
  const memberId = env.STAGING_VOICE_MOVE_MEMBER_ID;
  const channelIds = env.STAGING_VOICE_MOVE_CHANNEL_IDS;
  // Two snowflakes (up to 20 digits each) and one comma.
  const channels = channelIds && channelIds.length <= 41 ? channelIds.split(",") : [];
  const [first, second] = channels;
  if (
    !isMoveId(memberId) ||
    isQaFixtureId(memberId) ||
    channels.length !== 2 ||
    !isMoveId(first) ||
    !isMoveId(second) ||
    first === second
  )
    return null;
  return { memberId, first, second };
}

function stagingVoiceAdmission(request: Request, env: Env) {
  if (
    env.STAGING_VOICE_MOVE_ENABLED !== "true" ||
    env.APP_URL !== STAGING_APP_URL ||
    new URL(request.url).origin !== STAGING_APP_URL
  )
    return 404;
  if (request.headers.get("origin") !== STAGING_APP_URL) return 403;
}

function voiceJson(body: unknown, status = 200, retryAfter?: number): Response {
  const headers = new Headers({ "cache-control": "no-store, private" });
  if (retryAfter !== undefined) headers.set("retry-after", String(retryAfter));
  return Response.json(body, { status, headers });
}

function voiceRefusal(error: RefusalCode, status: number, requestId?: string): Response {
  return voiceJson(refusalBody(error, requestId), status);
}

const unconfirmed = (): Response => voiceJson({ error: "bot_unavailable" }, 502);

function moveResponse(answer: Receipt, fixtureSource: string): Response {
  const requestId = safeRequestId(answer.ok ? answer.requestId : answer.failure.requestId);
  if (requestId?.length !== 26) return unconfirmed();
  if (answer.ok) {
    const { outcome, from_channel_id: fromChannelId } = answer.result;
    if (
      answer.replayed ||
      !OUTCOMES.has(outcome) ||
      (outcome === "moved" && fromChannelId !== fixtureSource)
    ) {
      return unconfirmed();
    }
    const result = outcome === "moved" ? { outcome, from_channel_id: fixtureSource } : { outcome };
    return voiceJson({ ok: true, request_id: requestId, result });
  }

  const { code, status, retryable, retryAfterSeconds } = answer.failure;
  if (
    !(status === 403 && code === "action_not_allowed" && !retryable) &&
    !(status === 502 && code === "discord_unavailable" && retryable) &&
    !(status === 429 && code === "rate_limited" && retryable)
  )
    return unconfirmed();
  const error = { code, message: "request refused", retryable };
  return voiceJson(
    { ok: false, request_id: requestId, error },
    status,
    status === 429 ? (retryAfterSeconds ?? undefined) : undefined,
  );
}

async function probeSession(request: Request, env: Env, mode: Exclude<SessionReadMode, boolean>) {
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  const wire = signedCookiePairs(cookie, SESSION_COOKIE_NAMES).get(SESSION_COOKIE);
  const signed = await verifySignedCookie(wire, env.SESSION_SECRET, "hono");
  return readSession(signed, env, () => storeForEnv(env), mode);
}

async function matchSession(request: Request, env: Env, requestId?: string): Promise<Response> {
  const fixture = stagingVoiceFixture(env);
  const { revision } = revisionReadiness(env.CF_VERSION_METADATA);
  if (
    !fixture ||
    !env.SESSION_SECRET?.trim() ||
    !revision?.commit ||
    !WORKER_VERSION_ID.test(revision.version_id)
  )
    return voiceRefusal("not_found", 404, requestId);

  if (new URL(request.url).search) return voiceRefusal("invalid", 400, requestId);
  if (!isJsonMediaType(request.headers.get("content-type")))
    return voiceRefusal("unsupported_media_type", 415, requestId);
  const body = await request.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    Object.keys(body).length !== 2 ||
    !("discord_id" in body) ||
    !isMoveId(body.discord_id) ||
    !("channel_ids" in body) ||
    !Array.isArray(body.channel_ids) ||
    body.channel_ids.length !== 2 ||
    !body.channel_ids.every(isMoveId)
  )
    return voiceRefusal("invalid", 400, requestId);
  const { memberId, first, second } = fixture;
  if (
    body.discord_id !== memberId ||
    body.channel_ids[0] !== first ||
    body.channel_ids[1] !== second
  )
    return voiceRefusal("forbidden", 403, requestId);

  const session = await probeSession(request, env, {
    currentMemberId: memberId,
    requireFreshRoles: true,
  });
  if (!session) return voiceRefusal("forbidden", 403, requestId);

  return voiceJson({ matched: true, observed_at: new Date().toISOString(), revision });
}

async function moveMember(request: Request, env: Env, requestId?: string): Promise<Response> {
  const { BOT_ENDPOINT_URL: url, BOT_SHARED_SECRET: secret, BOT_KEY_ID: keyId } = env;
  const fixture = stagingVoiceFixture(env);
  if (
    !fixture ||
    (url !== STAGING_BOT_ORIGIN && url !== `${STAGING_BOT_ORIGIN}/`) ||
    !secret?.trim() ||
    !keyId?.trim()
  )
    return voiceRefusal("not_found", 404, requestId);
  const { memberId, first, second } = fixture;

  if (new URL(request.url).search) return voiceRefusal("invalid", 400, requestId);
  if (!isJsonMediaType(request.headers.get("content-type")))
    return voiceRefusal("unsupported_media_type", 415, requestId);
  const body = await request.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    Object.keys(body).length !== 1 ||
    !("channel_id" in body) ||
    typeof body.channel_id !== "string"
  )
    return voiceRefusal("invalid", 400, requestId);
  if (body.channel_id !== first && body.channel_id !== second)
    return voiceRefusal("forbidden", 403, requestId);

  const session = await probeSession(request, env, { currentMemberId: memberId });
  if (!session) return voiceRefusal("forbidden", 403, requestId);

  try {
    const answer = await send(
      { url, secret, keyId, timeoutSeconds: 5, fetchFn: fetch, strictReceipt: true },
      { action: "voice.move_member", discord_id: session.row.userId, channel_id: body.channel_id },
      null,
    );
    return moveResponse(answer, body.channel_id === first ? second : first);
  } catch {
    // The move may have reached the receiver. Return an unconfirmed result.
    return unconfirmed();
  }
}

export function registerStagingVoiceMove(app: Hono<Web>): void {
  const actionLimit = requestBodyLimit("action");
  const moveThrottle = throttle("staging-voice-move", AUTH_THROTTLE_PER_MINUTE);
  const gate: MiddlewareHandler<Web> = async (c, next) => {
    c.header("cache-control", "no-store, private");
    const refusal = stagingVoiceAdmission(c.req.raw, c.env);
    if (refusal === 404) return voiceRefusal("not_found", 404, c.get("requestId"));
    if (refusal === 403) return crossOriginRefusal(c);
    return next();
  };
  app.post(STAGING_VOICE_MOVE_PATH, gate, actionLimit, moveThrottle, (c) =>
    moveMember(c.req.raw, c.env, c.get("requestId")),
  );
  app.post(STAGING_VOICE_SESSION_PATH, gate, actionLimit, (c) =>
    matchSession(c.req.raw, c.env, c.get("requestId")),
  );
}

/** Kit supplies host and global origin admission before this endpoint runs. */
export async function fetchKitStagingVoiceProbe(request: Request, env: Env, requestId?: string) {
  const path = new URL(request.url).pathname;
  if (
    request.method !== "POST" ||
    (path !== STAGING_VOICE_MOVE_PATH && path !== STAGING_VOICE_SESSION_PATH)
  )
    return new Response(null, { status: 404 });

  const id = safeRequestId(requestId);
  try {
    const refusal = stagingVoiceAdmission(request, env);
    if (refusal === 404) return voiceRefusal("not_found", 404, id);
    if (refusal === 403) return await fetchCrossOriginResponse(request, env.DISCORD_INVITE_URL, id);
    const limited = await limitRequestBody(request, "action");
    if (!limited.ok) return await fetchUploadRefusal(request, limited.status, id);
    if (path === STAGING_VOICE_SESSION_PATH) return await matchSession(limited.request, env, id);
    const verdict = await checkRequestThrottle(
      request,
      env,
      "staging-voice-move",
      AUTH_THROTTLE_PER_MINUTE,
    );
    if (verdict.limited)
      return await publicRateLimitResponse(request, env.DISCORD_INVITE_URL, id, verdict.retryAfter);
    return await moveMember(limited.request, env, id);
  } catch (err) {
    return unhandledEndpointError(err, request, path, env.DISCORD_INVITE_URL, id);
  }
}
