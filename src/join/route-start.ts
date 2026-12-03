// GET and HEAD /join/discord.
//
// Throttle, then 302 to Discord with identify+guilds.join. Issues the journey
// (ten-minute state + optional source/next cookies) before redirecting.
import type { Hono } from "hono";
import { deleteCookie, setSignedCookie } from "hono/cookie";
import { authorizeUrl } from "../discord";
import type { Env } from "../env";
import { hashToken } from "../sessions";
import { safeNext, sanitizeSource } from "./service";
import {
  JOIN_NEXT_COOKIE,
  JOIN_SOURCE_COOKIE,
  JOIN_START_FAILED_NOTICE,
  JOIN_STATE_COOKIE,
  JOURNEY_TTL_SECONDS,
  joinRedirectUri,
  STATE_TTL_SECONDS,
  throttled,
  type Ctx,
  type JoinSessionHooks,
} from "./route-shared";

export function registerJoinStartRoutes(app: Hono<{ Bindings: Env }>, hooks: JoinSessionHooks) {
  app.get("/join/discord", (c) => startDiscordJoin(c, hooks));
}

type JoinStartResult = "started" | "degraded" | "rate_limited" | "unavailable";

// Known attribution labels. Any other source, even one that passed
// sanitizeSource, is logged as "other", so a pasted ID never reaches the logs.
const START_SOURCE_LABELS = new Set(["seo_deals", "seo_tool_crossplay", "seo_tool_timezone"]);

export function joinStartSourceLabel(source: string | null): string | null {
  if (source === null) return null;
  if (START_SOURCE_LABELS.has(source)) return source;
  return /^seo_game_[a-z0-9-]+$/.test(source) ? "seo_game" : "other";
}

// Funnel step 2 of view -> OAuth start -> join_attempts outcome. One line per
// GET carrying the user-activation Fetch Metadata headers; HEAD, prefetches
// and clients without the headers do not count.
// Only a fixed attribution label travels: no IDs, cookies or state.
function countJoinStart(c: Ctx, result: JoinStartResult, source: string | null) {
  if (
    c.req.method !== "GET" ||
    c.req.header("Sec-Fetch-Mode") !== "navigate" ||
    c.req.header("Sec-Fetch-User") !== "?1"
  )
    return;
  console.info({ event: "join_oauth_start", result, source: joinStartSourceLabel(source) });
}

export async function startDiscordJoin(c: Ctx, hooks: Pick<JoinSessionHooks, "storeFor">) {
  const source = sanitizeSource(c.req.query("source"));
  let limited: Response | null;
  try {
    limited = await throttled(c);
  } catch (err) {
    // The route's error handler keeps its 503 (outage) or 500 response.
    countJoinStart(c, "unavailable", source);
    throw err;
  }
  if (limited) {
    countJoinStart(c, "rate_limited", source);
    return limited;
  }
  const next = safeNext(c.req.query("next"));
  // The fallback target is the only place the retry intent survives: safe
  // next/source values ride back onto /join. The query encoding matches the
  // callback retry href; the path is the journey page, which puts both
  // values back on the one-click link. Hostile or absent values keep the
  // bare notice target. Both already passed their sanitizers above.
  // The degrade target also carries the fixed start-failed notice (E1): the
  // journey page renders it as a visible explanation of the failed start,
  // so the bounce is never silent. The value is fixed server-side and the
  // landing renders (never redirects), so the chain always terminates.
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
  let store: Awaited<ReturnType<typeof hooks.storeFor>>;
  try {
    store = await hooks.storeFor(c);
  } catch (err) {
    countJoinStart(c, "unavailable", source);
    throw err;
  }
  // A transient journey-store failure degrades to /join, never a 500 —
  // the same posture as GET /auth/discord. No state cookie is minted.
  try {
    await store.journeys.sweepExpired();
    if (!(await store.journeys.issue(await hashToken(state), "join"))) {
      countJoinStart(c, "degraded", source);
      c.header("cache-control", "no-store");
      return c.redirect(fallback, 302);
    }
  } catch {
    countJoinStart(c, "degraded", source);
    c.header("cache-control", "no-store");
    return c.redirect(fallback, 302);
  }
  // Each admitted journey owns its optional intent: a missing or rejected
  // value expires a stale cookie from an abandoned earlier start (same
  // shape as the callback's clearing), so the new state can never inherit
  // another journey's return target or attribution. Mirrors
  // rememberLoginNext for the auth flow.
  if (source) {
    await setSignedCookie(c, JOIN_SOURCE_COOKIE, source, c.env.SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      maxAge: JOURNEY_TTL_SECONDS,
    });
  } else {
    deleteCookie(c, JOIN_SOURCE_COOKIE, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });
  }
  if (next) {
    await setSignedCookie(c, JOIN_NEXT_COOKIE, next, c.env.SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      maxAge: JOURNEY_TTL_SECONDS,
    });
  } else {
    deleteCookie(c, JOIN_NEXT_COOKIE, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });
  }
  await setSignedCookie(c, JOIN_STATE_COOKIE, state, c.env.SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: STATE_TTL_SECONDS,
  });
  countJoinStart(c, "started", source);
  c.header("cache-control", "no-store, private");
  return c.redirect(authorizeUrl(c.env.DISCORD_CLIENT_ID, joinRedirectUri(c.env), state), 302);
}
