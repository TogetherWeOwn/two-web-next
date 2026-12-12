import type { Hono } from "hono";
import { authorizeUrl } from "../discord";
import type { Env } from "../env";
import { publicRateLimitResponse } from "../error-responses";
import { firstQueryValue } from "../auth/discord-redirect";
import { clearedCookieHeader, signedCookieHeader } from "../http/signed-cookie";
import { hashToken, type SessionStore } from "../sessions";
import { safeNext, sanitizeSource } from "./service";
import {
  JOIN_NEXT_COOKIE,
  JOIN_SOURCE_COOKIE,
  JOIN_START_FAILED_NOTICE,
  JOIN_STATE_COOKIE,
  JOURNEY_TTL_SECONDS,
  joinRedirectUri,
  joinThrottleVerdict,
  STATE_TTL_SECONDS,
  type JoinSessionHooks,
} from "./route-shared";

export function registerJoinStartRoutes(app: Hono<{ Bindings: Env }>, hooks: JoinSessionHooks) {
  app.get("/join/discord", (c) =>
    startDiscordJoin(c.req.raw, c.env, () => hooks.storeFor(c), c.get("requestId")),
  );
}

function redirect(location: string, cacheControl: string, cookies: string[] = []): Response {
  const headers = new Headers({ "cache-control": cacheControl, location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

type JoinStartResult = "started" | "degraded" | "rate_limited" | "unavailable";

const START_SOURCE_LABELS = new Set(["seo_deals", "seo_tool_crossplay", "seo_tool_timezone"]);

export function joinStartSourceLabel(source: string | null): string | null {
  if (source === null) return null;
  if (START_SOURCE_LABELS.has(source)) return source;
  return /^seo_game_[a-z0-9-]+$/.test(source) ? "seo_game" : "other";
}

function countJoinStart(request: Request, result: JoinStartResult, source: string | null) {
  if (
    request.method !== "GET" ||
    request.headers.get("Sec-Fetch-Mode") !== "navigate" ||
    request.headers.get("Sec-Fetch-User") !== "?1"
  )
    return;
  console.info({ event: "join_oauth_start", result, source: joinStartSourceLabel(source) });
}

export async function startDiscordJoin(
  request: Request,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  requestId?: unknown,
): Promise<Response> {
  const search = new URL(request.url).search;
  const source = sanitizeSource(firstQueryValue(search, "source"));
  let verdict: Awaited<ReturnType<typeof joinThrottleVerdict>>;
  try {
    verdict = await joinThrottleVerdict(request, env, requestId);
  } catch (err) {
    countJoinStart(request, "unavailable", source);
    throw err;
  }
  if (verdict.limited) {
    countJoinStart(request, "rate_limited", source);
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  const next = safeNext(firstQueryValue(search, "next"));
  const intent =
    next && source
      ? `next=${encodeURIComponent(next)}&source=${encodeURIComponent(source)}`
      : next
        ? `next=${encodeURIComponent(next)}`
        : source
          ? `source=${encodeURIComponent(source)}`
          : "";
  const fallback =
    intent === ""
      ? `/join?notice=${JOIN_START_FAILED_NOTICE}`
      : `/join?notice=${JOIN_START_FAILED_NOTICE}&${intent}`;
  const state = crypto.randomUUID();
  let store: SessionStore;
  try {
    store = await storeFor();
  } catch (err) {
    countJoinStart(request, "unavailable", source);
    throw err;
  }
  try {
    await store.journeys.sweepExpired();
    if (!(await store.journeys.issue(await hashToken(state), "join"))) {
      countJoinStart(request, "degraded", source);
      return redirect(fallback, "no-store");
    }
  } catch {
    countJoinStart(request, "degraded", source);
    return redirect(fallback, "no-store");
  }
  const secret = env.SESSION_SECRET;
  let response: Response;
  try {
    response = redirect(
      authorizeUrl(env.DISCORD_CLIENT_ID, joinRedirectUri(env), state),
      "no-store, private",
      [
        source
          ? await signedCookieHeader(JOIN_SOURCE_COOKIE, source, secret, JOURNEY_TTL_SECONDS)
          : clearedCookieHeader(JOIN_SOURCE_COOKIE),
        next
          ? await signedCookieHeader(JOIN_NEXT_COOKIE, next, secret, JOURNEY_TTL_SECONDS)
          : clearedCookieHeader(JOIN_NEXT_COOKIE),
        await signedCookieHeader(JOIN_STATE_COOKIE, state, secret, STATE_TTL_SECONDS),
      ],
    );
  } catch (err) {
    countJoinStart(request, "unavailable", source);
    throw err;
  }
  countJoinStart(request, "started", source);
  return response;
}
