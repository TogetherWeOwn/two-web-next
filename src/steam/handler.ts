import { generateCookie } from "hono/cookie";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { signedCookieHeader, signedCookiePairs, verifySignedCookie } from "../http/signed-cookie";
import { OAUTH_JOURNEY_TTL_SECONDS } from "../oauth-journeys";
import { deleteOpts } from "../return-journey";
import { hashToken, isValidSessionToken, newSessionToken } from "../sessions";
import {
  fetchSteamLibrary,
  parseSteamCallback,
  steamLoginUrl,
  verifySteamAssertion,
} from "./provider";
import { steamLinkingOrigin, steamNotices, type SteamNotice } from "./routes";
import type { steamStore } from "./store";

export const STEAM_STATE_COOKIE = "__Host-two_steam_state";
export const STEAM_NOTICE_COOKIE = "__Host-two_steam_notice";
export const STEAM_NOTICE_TTL_SECONDS = 60;
const steamCookies = new Set([STEAM_STATE_COOKIE, STEAM_NOTICE_COOKIE]);

export async function readSteamNotice(request: Request, secret: string, memberId: string) {
  const wire = signedCookiePairs(request.headers.get("cookie"), steamCookies).get(
    STEAM_NOTICE_COOKIE,
  );
  const value = await verifySignedCookie(wire, secret);
  const [owner, notice] = value?.split(":") ?? [];
  return owner === memberId && notice && Object.hasOwn(steamNotices, notice)
    ? steamNotices[notice as SteamNotice]
    : null;
}
type SteamPrincipal = { memberId: string; lineage: string; isActive: () => Promise<boolean> };
type Action = "login" | "callback" | "unlink" | "consent" | "sync";
type Dependencies = {
  principal: () => Promise<SteamPrincipal | 401 | 403 | 503>;
  store: () => Promise<ReturnType<typeof steamStore>>;
  throttle: () => Promise<Response | null>;
  fetcher?: typeof fetch;
};

const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };

function reply(status: number) {
  return new Response(null, { status, headers });
}

async function profile(secret: string, memberId: string, notice: SteamNotice, clearState: boolean) {
  const response = new Response(null, {
    status: 303,
    headers: { ...headers, location: "/profile#steam" },
  });
  response.headers.append(
    "set-cookie",
    await signedCookieHeader(
      STEAM_NOTICE_COOKIE,
      `${memberId}:${notice}`,
      secret,
      STEAM_NOTICE_TTL_SECONDS,
    ),
  );
  if (clearState)
    response.headers.append(
      "set-cookie",
      generateCookie(STEAM_STATE_COOKIE, "", { ...deleteOpts, maxAge: 0 }),
    );
  return response;
}

function startedFromProfile(request: Request, origin: string) {
  const { headers } = request;
  const mode = headers.get("sec-fetch-mode");
  const destination = headers.get("sec-fetch-dest");
  if (mode !== null && mode !== "navigate") return false;
  if (destination !== null && destination !== "document") return false;
  if (["purpose", "sec-purpose", "x-moz"].some((name) => /prefetch/i.test(headers.get(name) ?? "")))
    return false;
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const referrer = headers.get("referer");
  return referrer === `${origin}/profile` || Boolean(referrer?.startsWith(`${origin}/profile?`));
}

function requestHash(state: string, principal: SteamPrincipal) {
  return hashToken(JSON.stringify([state, principal.memberId, principal.lineage]));
}

async function consentValue(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    return null;
  const body = await readCappedBody(request, 256);
  if (body.truncated || (body.bytes !== 0 && body.text === "")) return null;
  const fields = new URLSearchParams(body.text);
  if (fields.get("preference") !== "steam") return null;
  if (fields.size === 1) return false;
  return fields.size === 2 && fields.get("sync") === "1" ? true : null;
}

export async function handleSteamRequest(
  action: Action,
  request: Request,
  env: Pick<Env, "APP_URL" | "STEAM_LINKING_ENABLED" | "STEAM_WEB_API_KEY" | "SESSION_SECRET">,
  deps: Dependencies,
): Promise<Response> {
  const origin = steamLinkingOrigin(env);
  const url = new URL(request.url);
  if (!origin || url.origin !== origin) return reply(404);
  if (request.method !== (action === "login" || action === "callback" ? "GET" : "POST"))
    return reply(405);
  if (action === "login" && !startedFromProfile(request, origin)) return reply(403);
  // Require an exact Origin for Steam form mutations. The kit-wide gate also
  // rejects cross-origin requests before session resolution.
  if (request.method === "POST" && request.headers.get("origin") !== origin) return reply(403);
  let owner: string | undefined;
  try {
    const principal = await deps.principal();
    if (typeof principal === "number") return reply(principal);
    const { memberId } = principal;
    owner = memberId;
    const show = (notice: SteamNotice, clearState = false) =>
      profile(env.SESSION_SECRET, memberId, notice, clearState);

    if (action === "callback") {
      const wire = signedCookiePairs(request.headers.get("cookie"), steamCookies).get(
        STEAM_STATE_COOKIE,
      );
      const state = await verifySignedCookie(wire, env.SESSION_SECRET);
      const assertion = isValidSessionToken(state) ? parseSteamCallback(url, origin, state) : null;
      if (!assertion || !state) return show("link_failed");
      const store = await deps.store();
      const hash = await requestHash(state, principal);
      if (!(await store.claim(memberId, hash))) return show("link_failed");
      if (assertion.kind === "cancel") {
        const finished = await store.complete(memberId, hash, null);
        return show("cancelled", finished);
      }
      const verified = await verifySteamAssertion(assertion.fields, deps.fetcher);
      const active = verified === true && (await principal.isActive());
      const finished = await store.complete(memberId, hash, active ? assertion.steamId : null);
      return show(active && finished ? "linked" : "link_failed", finished);
    }

    // Keep withdrawal available even when the start/sync throttle is spent.
    if (action === "login" || action === "sync") {
      const limited = await deps.throttle();
      if (limited) return limited;
    }
    const store = await deps.store();
    if (action === "login") {
      const state = newSessionToken();
      if (!(await store.start(memberId, await requestHash(state, principal))))
        return show("link_failed");
      const cookie = await signedCookieHeader(
        STEAM_STATE_COOKIE,
        state,
        env.SESSION_SECRET,
        OAUTH_JOURNEY_TTL_SECONDS,
      );
      return new Response(null, {
        status: 303,
        headers: { ...headers, location: steamLoginUrl(origin, state), "set-cookie": cookie },
      });
    }
    if (action === "unlink") {
      await store.unlink(memberId);
      return show("unlinked", true);
    }
    if (action === "consent") {
      const optedIn = await consentValue(request);
      if (optedIn === null) return reply(400);
      if (!(await store.setConsent(memberId, optedIn))) return show("link_failed");
      return show(optedIn ? "consent_on" : "consent_off");
    }
    if (!env.STEAM_WEB_API_KEY) return show("unavailable");
    const token = crypto.randomUUID();
    const steamId = await store.startSync(memberId, token);
    if (!steamId) return show("sync_wait");
    const library = await fetchSteamLibrary(steamId, env.STEAM_WEB_API_KEY, deps.fetcher);
    if (library.kind === "private") return show("sync_private");
    if (library.kind === "unavailable") return show("unavailable");
    if (!(await principal.isActive())) return reply(401);
    return show((await store.finishSync(memberId, token, library.games)) ? "synced" : "sync_wait");
  } catch {
    // Database/HTTP errors can contain identifiers or request headers.
    console.warn("Steam account request failed", { action });
    return owner ? profile(env.SESSION_SECRET, owner, "unavailable", false) : reply(503);
  }
}
