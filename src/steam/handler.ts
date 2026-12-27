import { timingSafeEqualHex } from "../agent-events/payload";
import { hmacSha256Hex } from "../bot/signer";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { profileFormRefusal } from "../profiles/form-refusal";
import { hashToken, isValidSessionToken, newSessionToken } from "../sessions";
import { parseSteamCallback, steamLoginUrl, verifySteamAssertion } from "./provider";
import { steamLinkingOrigin, steamNotices, type SteamNotice } from "./routes";
import type { steamStore } from "./store";
import { syncSteamMember } from "./sync";

const NOTICE_TTL_MS = 60_000;

function signNotice(secret: string, memberId: string, notice: string, expires: string) {
  return hmacSha256Hex(secret, JSON.stringify(["steam-profile-notice", memberId, notice, expires]));
}

const MAX_NOTICE_LENGTH = Math.max(...Object.keys(steamNotices).map((key) => key.length)) + 79;

export async function readSteamNotice(
  url: URL,
  secret: string,
  memberId: string,
  now = Date.now(),
) {
  const wire = url.searchParams.get("steam_notice");
  if (!secret || !wire || wire.length > MAX_NOTICE_LENGTH) return null;
  const [notice, expires, mac, extra] = wire.split(".");
  if (!notice || !Object.hasOwn(steamNotices, notice) || !expires || !mac || extra !== undefined)
    return null;
  const remaining = Number(expires) - now;
  if (!/^\d{13}$/.test(expires) || remaining <= 0 || remaining > NOTICE_TTL_MS) return null;
  const expected = await signNotice(secret, memberId, notice, expires);
  return timingSafeEqualHex(mac, expected) ? steamNotices[notice as SteamNotice] : null;
}
type SteamPrincipal = { memberId: string; lineage: string; isActive: () => Promise<boolean> };
type Action = "login" | "callback" | "unlink" | "consent" | "sync";
type Dependencies = {
  principal: () => Promise<SteamPrincipal | 401 | 403 | 503>;
  store: () => Promise<
    Pick<
      ReturnType<typeof steamStore>,
      | "start"
      | "claim"
      | "complete"
      | "unlink"
      | "setConsent"
      | "setCommunitySnapshotsOptOut"
      | "claimSync"
      | "finishSync"
      | "backOff"
    >
  >;
  limitRequest: (memberId: string) => Promise<Response | null>;
  fetcher?: typeof fetch;
};

const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };

function reply(status: number) {
  return new Response(null, { status, headers });
}

async function refuse(request: Request, status: 401 | 403 | 503) {
  const page = await profileFormRefusal(request, status);
  page.headers.set("referrer-policy", headers["referrer-policy"]);
  return page;
}

function noticeSection(notice: SteamNotice) {
  return notice.startsWith("community_snapshots") ? "community-counts" : "steam";
}

async function profile(secret: string, memberId: string, notice: SteamNotice) {
  const expires = String(Date.now() + NOTICE_TTL_MS);
  const mac = await signNotice(secret, memberId, notice, expires);
  return new Response(null, {
    status: 303,
    headers: {
      ...headers,
      location: `/profile?steam_notice=${notice}.${expires}.${mac}#${noticeSection(notice)}`,
    },
  });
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
  return (
    referrer === `${origin}/profile` ||
    referrer === `${origin}/` ||
    Boolean(referrer?.startsWith(`${origin}/profile?`))
  );
}

function requestHash(state: string, principal: SteamPrincipal) {
  return hashToken(JSON.stringify([state, principal.memberId, principal.lineage]));
}

async function postedFields(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    return null;
  const body = await readCappedBody(request, 256);
  if (body.truncated || (body.bytes !== 0 && body.text === "")) return null;
  return new URLSearchParams(body.text);
}

function consentValue(fields: URLSearchParams | null) {
  const preference = fields?.get("preference");
  if (!fields || (preference !== "steam" && preference !== "community-snapshots")) return null;
  const input = preference === "steam" ? "sync" : "opt_out";
  if (fields.size === 1) return { preference, checked: false };
  return fields.size === 2 && fields.get(input) === "1" ? { preference, checked: true } : null;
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
  if (request.method === "POST" && request.headers.get("origin") !== origin) return reply(403);
  if (!env.SESSION_SECRET) return reply(503);
  let owner: string | undefined;
  let failure: SteamNotice = "unavailable";
  try {
    const principal = await deps.principal();
    if (typeof principal === "number") return refuse(request, principal);
    const { memberId } = principal;
    owner = memberId;
    const show = (notice: SteamNotice) => profile(env.SESSION_SECRET, memberId, notice);
    const fields = request.method === "POST" ? await postedFields(request) : null;
    // An old tab can still show an account this browser has since signed out of.
    const shownMember = fields?.get("member");
    if (shownMember && shownMember !== memberId) return show("account_changed");
    fields?.delete("member");

    if (action === "callback") {
      const state = url.search.length <= 8_192 ? url.searchParams.get("state") : null;
      const assertion = isValidSessionToken(state) ? parseSteamCallback(url, origin, state) : null;
      if (!assertion || !state) return show("link_failed");
      const store = await deps.store();
      const hash = await requestHash(state, principal);
      if (!(await store.claim(memberId, hash))) return show("link_failed");
      if (assertion.kind === "cancel") {
        await store.complete(memberId, hash, null);
        return show("cancelled");
      }
      const verified = await verifySteamAssertion(assertion.fields, deps.fetcher);
      const active = verified === true && (await principal.isActive());
      const finished = await store.complete(memberId, hash, active ? assertion.steamId : null);
      return show(active && finished ? "linked" : "link_failed");
    }

    if (action === "login" || action === "sync") {
      const limited = await deps.limitRequest(memberId);
      if (limited) return limited;
    }
    const store = await deps.store();
    if (action === "login") {
      const state = newSessionToken();
      if (!(await store.start(memberId, await requestHash(state, principal))))
        return show("link_failed");
      return new Response(null, {
        status: 303,
        headers: { ...headers, location: steamLoginUrl(origin, state) },
      });
    }
    if (action === "unlink") {
      await store.unlink(memberId);
      return show("unlinked");
    }
    if (action === "consent") {
      const value = consentValue(fields);
      if (value === null) return reply(400);
      if (value.preference === "community-snapshots") {
        failure = "community_snapshots_unavailable";
        if (!(await principal.isActive())) return refuse(request, 401);
        await store.setCommunitySnapshotsOptOut(memberId, value.checked);
        return show(value.checked ? "community_snapshots_off" : "community_snapshots_on");
      }
      if (!(await principal.isActive())) return refuse(request, 401);
      if (!(await store.setConsent(memberId, value.checked))) return show("link_failed");
      return show(value.checked ? "consent_on" : "consent_off");
    }
    if (!env.STEAM_WEB_API_KEY) return show("unavailable");
    const result = await syncSteamMember(store, memberId, env.STEAM_WEB_API_KEY, {
      fetcher: deps.fetcher,
      beforeCommit: principal.isActive,
    });
    if (result === "session-ended") return refuse(request, 401);
    if (result === "private") return show("sync_private");
    if (result === "synced" || result === "unavailable") return show(result);
    return show("sync_wait");
  } catch {
    console.warn("Steam account request failed", { action });
    return owner ? profile(env.SESSION_SECRET, owner, failure) : refuse(request, 503);
  }
}
