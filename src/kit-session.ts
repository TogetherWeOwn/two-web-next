import { exceptionClass } from "./alerts";
import type { Env } from "./env";
import { AUTH_STATUS_COOKIE } from "./http/auth-status";
import { persistentSessionStore } from "./http/session";
import {
  readSignedCookie,
  signedCookieHeader,
  signedCookiePairs,
  verifySignedCookie,
} from "./http/signed-cookie";
import type { KitEventsSession } from "./kit-events";
import { safeNext } from "./join/service";
import {
  JOIN_RESULT_COOKIE,
  LOGIN_INTENDED_COOKIE,
  LOGIN_NEXT_COOKIE,
  type JoinResult,
} from "./return-journey";
import type { HookEventLike } from "./route-ownership";
import {
  refreshSessionRoles,
  roleRecheckConfigFor,
  type RoleRecheckConfig,
} from "./session-role-refresh";
import { SESSION_COOKIE } from "./session-cookie";
import {
  hashToken,
  isValidSessionToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
  type SessionStore,
  sessionReadFacts,
} from "./sessions";
import { EXPIRED_WRITE_COOKIE } from "./write-recovery";

export type KitSession = {
  userId: string;
  username: string;
  avatar: string | null;
  member: boolean;
  moderator: boolean;
};

export type KitSessionStatus = "authenticated" | "guest" | "unknown";

export type KitRequestSession = {
  status: KitSessionStatus;
  session: KitSession | null;
};

export type KitReturnJourney = {
  returnTo: string | null;
  joinResult: JoinResult | null;
  expiredWrite: string | null;
};

export type KitLocals = KitRequestSession & KitReturnJourney;

export type RequestSessionDeps = {
  sessionSecret: string;
  store: SessionStore | (() => Promise<SessionStore>);
  roleRecheck: RoleRecheckConfig | null;
};

const GUEST: KitRequestSession = { status: "guest", session: null };
const UNKNOWN: KitRequestSession = { status: "unknown", session: null };
const NO_JOURNEY: KitReturnJourney = { returnTo: null, joinResult: null, expiredWrite: null };

const KIT_COOKIE_NAMES: ReadonlySet<string> = new Set([
  SESSION_COOKIE,
  LOGIN_NEXT_COOKIE,
  LOGIN_INTENDED_COOKIE,
  JOIN_RESULT_COOKIE,
  EXPIRED_WRITE_COOKIE,
]);

async function verifiedCookies(
  request: Request,
  sessionSecret: string,
): Promise<Record<string, string | null> | null> {
  if (!sessionSecret) return null;
  const encoded = signedCookiePairs(request.headers.get("cookie"), KIT_COOKIE_NAMES);
  try {
    return Object.fromEntries(
      await Promise.all(
        [...encoded].map(
          async ([name, value]) => [name, await verifySignedCookie(value, sessionSecret)] as const,
        ),
      ),
    );
  } catch {
    return null;
  }
}

const requestStores = new WeakMap<Request, { env: Env; store: Promise<SessionStore> }>();

function storeForRequest(env: Env, request: Request): Promise<SessionStore> {
  const hit = requestStores.get(request);
  if (hit?.env === env) return hit.store;
  const store = persistentSessionStore(env).then((resolved) => {
    if (!resolved) throw new Error("Missing session store");
    return resolved;
  });
  const entry = { env, store };
  requestStores.set(request, entry);
  entry.store.catch(() => {
    if (requestStores.get(request) === entry) requestStores.delete(request);
  });
  return entry.store;
}

/**
 * One request's one session decision. Pure read: no rotation, no revocation,
 * no Set-Cookie — a concurrent or abandoned read cannot strand the session.
 */
export async function resolveRequestSession(
  request: Request,
  deps: RequestSessionDeps,
): Promise<KitRequestSession> {
  const { status, session } = await readKitSession(request, deps);
  return { status, session };
}

// The status key stays server-side. Only the public session fields belong in Kit locals.
type SessionRead = KitRequestSession & { statusHash?: string | null };

async function readKitSession(request: Request, deps: RequestSessionDeps): Promise<SessionRead> {
  const cookies = await verifiedCookies(request, deps.sessionSecret);
  if (!cookies) return UNKNOWN;
  const raw = cookies[SESSION_COOKIE];
  if (!isValidSessionToken(raw)) return GUEST;
  const tokenHash = await hashToken(raw);
  const store = typeof deps.store === "function" ? await deps.store() : deps.store;
  let row;
  try {
    row = await store.get(tokenHash);
  } catch (err) {
    console.warn("kit session store unavailable", { exception: exceptionClass(err) });
    return UNKNOWN;
  }
  if (!row) return GUEST;
  const statusHash = sessionReadFacts(row, tokenHash)?.statusHash;
  if (deps.roleRecheck) {
    const refreshed = await refreshSessionRoles(store, tokenHash, row, deps.roleRecheck);
    if (!refreshed) return GUEST;
    row = refreshed;
  }
  return {
    status: "authenticated",
    statusHash,
    session: {
      userId: row.userId,
      username: row.username,
      avatar: row.avatar,
      member: row.member,
      moderator: row.moderator,
    },
  };
}

/**
 * Memoize the decision per Request object: the hook resolves once and every
 * Kit load reuses the same promise, so parallel reads share one store.get.
 * Keyed by object identity — never shared across requests, so a Discord role
 * recompute on the next request is always picked up fresh.
 */
export function createRequestSessionCache(): (
  request: Request,
  deps: RequestSessionDeps,
) => Promise<KitRequestSession> {
  const memo = new WeakMap<Request, Promise<KitRequestSession>>();
  return (request, deps) => {
    const hit = memo.get(request);
    if (hit) return hit;
    const pending = resolveRequestSession(request, deps);
    memo.set(request, pending);
    return pending;
  };
}

function joinResultOf(value: string | null | undefined): JoinResult | null {
  return value === "added" || value === "already_member" ? value : null;
}

function expiredWriteOf(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.startsWith("pending|")) return null;
  return safeNext(value.slice("pending|".length));
}

/**
 * Kit-visible return state, read-only: the safe destination the OAuth
 * callback would honor, the one-shot join flash, and the pending
 * expired-write notice. This peek never deletes. A profile destination
 * expires a valid flash only after the member-read boundary releases a
 * successful HTML GET; every other Kit read still leaves consumption to the
 * route that renders the banner. HEAD/POST reads leave the join flash
 * pending so a peek cannot double-spend it.
 */
export async function readReturnJourney(
  request: Request,
  sessionSecret: string,
): Promise<KitReturnJourney> {
  const cookies = await verifiedCookies(request, sessionSecret);
  if (!cookies) return NO_JOURNEY;
  const next = cookies[LOGIN_NEXT_COOKIE];
  const intended = cookies[LOGIN_INTENDED_COOKIE];
  return {
    returnTo:
      safeNext(typeof next === "string" ? next : null) ??
      safeNext(typeof intended === "string" ? intended : null),
    joinResult: request.method === "GET" ? joinResultOf(cookies[JOIN_RESULT_COOKIE]) : null,
    expiredWrite: expiredWriteOf(cookies[EXPIRED_WRITE_COOKIE]),
  };
}

const eventsPageSessions = new WeakMap<Request, SessionRead>();

/**
 * Read-only viewer bits for the native Kit events list (src/kit-events.ts).
 * Same decision as the bridge's session half, projected to the fields the list
 * load needs. The user id only reads that member's own RSVPs. An outage resolves
 * to null (guest render with no drafts), never to a false logout, and nothing
 * here rotates or revokes.
 */
export function kitEventsSessionFor(
  env: Env,
): (request: Request) => Promise<KitEventsSession | null> {
  return async (request) => {
    try {
      const decision = await readKitSession(request, {
        sessionSecret: env.SESSION_SECRET,
        store: () => storeForRequest(env, request),
        roleRecheck: roleRecheckConfigFor(env),
      });
      eventsPageSessions.set(request, decision);
      return decision.status === "authenticated" && decision.session
        ? {
            userId: decision.session.userId,
            username: decision.session.username,
            member: decision.session.member,
            moderator: decision.session.moderator,
          }
        : null;
    } catch (err) {
      console.warn("kit events session store unavailable", { exception: exceptionClass(err) });
      return null;
    }
  };
}

/**
 * Read-only join-flash peek for the native Kit events list. The load consumes
 * the cookie itself on full renders; this peek only decides shared-cache
 * eligibility, so it never deletes anything.
 */
export function kitEventsJourneyFor(
  env: Env,
): (request: Request) => Promise<"added" | "already_member" | null> {
  return async (request) => (await readReturnJourney(request, env.SESSION_SECRET)).joinResult;
}

export function kitSessionBridge(env: Env): (event: HookEventLike) => Promise<KitLocals> {
  return async (event) => {
    const [session, journey] = await Promise.all([
      (async (): Promise<KitRequestSession> => {
        try {
          return await resolveRequestSession(event.request, {
            sessionSecret: env.SESSION_SECRET,
            store: () => storeForRequest(env, event.request),
            roleRecheck: roleRecheckConfigFor(env),
          });
        } catch (err) {
          console.warn("kit session bridge store unavailable", {
            exception: exceptionClass(err),
          });
          return UNKNOWN;
        }
      })(),
      readReturnJourney(event.request, env.SESSION_SECRET),
    ]);
    return { ...session, ...journey };
  };
}

/** Recheck the signed bearer after the hook releases an eligible document. */
export function kitDocumentRotationFor(env: Env): (event: HookEventLike) => Promise<string | null> {
  return async (event) => {
    const locals = event.locals as Partial<KitLocals> | undefined;
    const bits = locals?.status === "authenticated" ? locals.session : null;
    if (!bits || !env.SESSION_SECRET) return null;
    const cookies = await verifiedCookies(event.request, env.SESSION_SECRET);
    const raw = cookies?.[SESSION_COOKIE];
    if (!isValidSessionToken(raw)) return null;
    const store = await storeForRequest(env, event.request);
    return rotateDocument(event.request, env, store, await hashToken(raw), bits);
  };
}

async function rotateDocument(
  request: Request,
  env: Env,
  store: SessionStore,
  tokenHash: string,
  bits: KitSession,
): Promise<string | null> {
  const replacement = newSessionToken();
  const cookie = await signedCookieHeader(
    SESSION_COOKIE,
    replacement,
    env.SESSION_SECRET,
    SESSION_TTL_SECONDS,
  );
  const replacementHash = await hashToken(replacement);
  // Finish signing before retiring the bearer. After commit, a lost response leaves only grace.
  if (request.signal.aborted) return null;
  const rotated = await store.rotate(tokenHash, {
    tokenHash: replacementHash,
    userId: bits.userId,
    username: bits.username,
    avatar: bits.avatar,
    member: bits.member,
    moderator: bits.moderator,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
  });
  return rotated ? cookie : null;
}

/** Only renew the session that actually supplied the calendar's viewer. */
export function kitEventsRenewalFor(env: Env): (event: HookEventLike) => Promise<string[] | null> {
  return async ({ request }) => {
    const decision = eventsPageSessions.get(request);
    if (!decision?.session || request.signal.aborted) return null;
    const raw = (await verifiedCookies(request, env.SESSION_SECRET))?.[SESSION_COOKIE];
    if (!isValidSessionToken(raw)) return null;
    const tokenHash = await hashToken(raw);
    const store = await storeForRequest(env, request);
    const key =
      decision.statusHash === undefined ? await store.statusHash(tokenHash) : decision.statusHash;
    if (!key || !/^[a-f0-9]{64}$/.test(key)) return null;
    const status = await signedCookieHeader(
      AUTH_STATUS_COOKIE,
      key,
      env.SESSION_SECRET,
      SESSION_TTL_SECONDS,
    );
    // A concurrent logout holds the incoming cookies. It needs this key to revoke a replacement.
    if ((await readSignedCookie(request, AUTH_STATUS_COOKIE, env.SESSION_SECRET)) !== key)
      return [status];
    const cookie = await rotateDocument(request, env, store, tokenHash, decision.session);
    return cookie ? [cookie, status] : null;
  };
}

/**
 * Rotating renewal for admin reads. A current bearer mints a fresh token
 * with a 120-minute window. Grace reads never refresh cookies.
 * The hook core calls this only after the member-read boundary releases a
 * successful GET document or the authorized legacy event create or edit redirect.
 * Refusals, failures and login bounces leave the presented bearer intact.
 *
 * Rotate, not slide: re-verify the signed bearer (locals are never trusted
 * alone), gate on a current bearer (statusHash present) so grace/predecessor
 * reads return null without a store write, re-read the live row and re-gate
 * on its moderator bit, mint a fresh token, atomically replace the row with
 * the row's own identity bits, and sign the
 * REPLACEMENT, never the presented token. Rotation preserves the lineage
 * key and created_at (src/sessions.ts), so the 24h absolute cap is
 * unaffected. A lost race (rotate resolves false) returns null like any
 * other expected non-rotation; only a store failure propagates, and the
 * hook core renders the released page without renewal then (rotate is one
 * atomic statement, so a throw leaves the old row live as current).
 * Non-moderators and anonymous callers get null with zero store writes.
 */
export function kitAdminRenewalFor(env: Env): (event: HookEventLike) => Promise<string | null> {
  return async (event) => {
    const locals = event.locals as Partial<KitLocals> | undefined;
    const bits = locals?.status === "authenticated" ? locals.session : null;
    if (!bits?.moderator || !env.SESSION_SECRET) return null;
    const cookies = await verifiedCookies(event.request, env.SESSION_SECRET);
    const raw = cookies?.[SESSION_COOKIE];
    if (!isValidSessionToken(raw)) return null;
    const store = await storeForRequest(env, event.request);
    const tokenHash = await hashToken(raw);
    const storedRow = await store.get(tokenHash);
    if (!storedRow) return null;
    const facts = sessionReadFacts(storedRow, tokenHash);
    if (!(facts ? facts.statusHash : await store.statusHash(tokenHash))) return null;
    const row = await refreshSessionRoles(store, tokenHash, storedRow, roleRecheckConfigFor(env));
    if (!row?.moderator) return null;
    const replacement = newSessionToken();
    const rotated = await store.rotate(tokenHash, {
      tokenHash: await hashToken(replacement),
      userId: row.userId,
      username: row.username,
      avatar: row.avatar,
      member: row.member,
      moderator: row.moderator,
      expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
    });
    if (!rotated) return null;
    return signedCookieHeader(SESSION_COOKIE, replacement, env.SESSION_SECRET, SESSION_TTL_SECONDS);
  };
}

/** The hook alone supplies the proof of a full account document released by the audit boundary. */
export function kitAuthStatusCookieFor(
  env: Env,
): (event: HookEventLike, releasedAccountDocument?: boolean) => Promise<string | null> {
  return async (event, releasedAccountDocument = false) => {
    const locals = event.locals as Partial<KitLocals> | undefined;
    const admin = /^\/admin(?:\/|$)/.test(event.url.pathname) && locals?.session?.moderator;
    const account = releasedAccountDocument && locals?.session;
    if (
      event.request.method !== "GET" ||
      locals?.status !== "authenticated" ||
      (!admin && !account) ||
      !env.SESSION_SECRET
    )
      return null;

    try {
      const cookies = await verifiedCookies(event.request, env.SESSION_SECRET);
      const token = cookies?.[SESSION_COOKIE];
      if (!isValidSessionToken(token)) return null;
      const store = await storeForRequest(env, event.request);
      const key = await store.statusHash(await hashToken(token));
      if (!key || !/^[a-f0-9]{64}$/.test(key)) return null;
      return await signedCookieHeader(
        AUTH_STATUS_COOKIE,
        key,
        env.SESSION_SECRET,
        SESSION_TTL_SECONDS,
      );
    } catch {
      return null;
    }
  };
}
