import { dbFor } from "../admin/db";
import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { decodeRoutePath } from "../http/path";
import { readSession, storeForEnv } from "../http/session";
import { signedCookiePairs, verifySignedCookie } from "../http/signed-cookie";
import { checkWebThrottle } from "../http/throttle";
import { POLICY_VERSION } from "../privacy";
import { SESSION_COOKIE } from "../session-cookie";
import { hashToken, isValidSessionToken } from "../sessions";
import { throttleStore } from "../throttle";
import { fetchSteamLibrary } from "./provider";
import { steamStore } from "./store";

type SyncStore = Pick<ReturnType<typeof steamStore>, "claimSync" | "finishSync" | "backOff">;
const concurrency = 5;

export async function steamManualSyncThrottle(request: Request, env: Env, memberId: string) {
  const sql = await throttleStore({ env });
  if (!sql) throw new Error("Steam sync throttle unavailable");
  return checkWebThrottle(sql, `steam-sync-member:${memberId}`, 1);
}

export function steamSyncEnabled(env: Pick<Env, "STEAM_LINKING_ENABLED">) {
  return env.STEAM_LINKING_ENABLED === "true" && POLICY_VERSION >= 10;
}

export async function syncSteamMember(
  store: SyncStore,
  memberId: string,
  apiKey: string,
  { daily = false, fetcher = fetch, beforeCommit = async () => true } = {},
) {
  const token = crypto.randomUUID();
  const claim = await store.claimSync(memberId, token, daily);
  if (claim.kind !== "claimed") return claim.kind;

  const library = await fetchSteamLibrary(claim.steamId, apiKey, fetcher);
  if (library.kind === "rate-limited") {
    await store.backOff(library.retryAfterSeconds);
    return library.kind;
  }
  if (library.kind === "unavailable") return library.kind;
  if (!(await beforeCommit())) return "session-ended";
  if (!(await store.finishSync(memberId, token, library.kind === "ok" ? library.games : [])))
    return "skipped";
  return library.kind === "ok" ? "synced" : "private";
}

export async function syncSteamDaily(
  store: SyncStore & Pick<ReturnType<typeof steamStore>, "dueForSync">,
  apiKey: string,
  fetcher = fetch,
) {
  const page = await store.dueForSync(100);
  let failed = 0;
  for (let offset = 0; offset < page.length; offset += concurrency) {
    const results = await Promise.allSettled(
      page
        .slice(offset, offset + concurrency)
        .map(({ memberId }) => syncSteamMember(store, memberId, apiKey, { daily: true, fetcher })),
    );
    failed += results.filter(
      (result) => result.status === "rejected" || result.value === "unavailable",
    ).length;
    if (results.some((result) => result.status === "fulfilled" && result.value === "rate-limited"))
      break;
  }
  if (failed > 0) throw new Error("One or more Steam library syncs failed");
}

export const STEAM_SYNC_PATH = "/auth/steam/sync";
export function kitSteamSyncFamily(env: Pick<Env, "STEAM_LINKING_ENABLED">) {
  return {
    flag: steamSyncEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: STEAM_SYNC_PATH, enabled: true, reads: "public" }],
  } as const;
}
const sessionCookie = new Set([SESSION_COOKIE]);
const syncStatus = {
  synced: 204,
  "session-ended": 401,
  skipped: 409,
  private: 409,
  "rate-limited": 429,
  unavailable: 503,
};

function reply(status: number) {
  return new Response(null, { status, headers: { "cache-control": "private, no-store" } });
}

export async function respondToSteamSync(request: Request, env: Env) {
  if (!steamSyncEnabled(env)) return reply(404);
  const url = new URL(request.url);
  const origin = env.APP_URL.replace(/\/$/, "");
  if (
    url.origin !== origin ||
    decodeRoutePath(url.pathname) !== STEAM_SYNC_PATH ||
    (url.protocol !== "https:" && !fixtureOrigin(env.APP_URL))
  )
    return reply(404);
  if (request.method !== "POST") return reply(405);
  if (request.headers.get("origin") !== origin) return reply(403);
  if (!env.STEAM_WEB_API_KEY || !env.SESSION_SECRET) return reply(503);

  try {
    const wire = signedCookiePairs(request.headers.get("cookie"), sessionCookie).get(
      SESSION_COOKIE,
    );
    const token = await verifySignedCookie(wire, env.SESSION_SECRET);
    if (!isValidSessionToken(token)) return reply(401);
    const auth = await readSession(token, env, () => storeForEnv(env), false);
    if (!auth) return reply(401);
    if (!auth.row.member) return reply(403);
    const lineage = await auth.store.statusHash(await hashToken(token));
    if (!lineage) return reply(401);
    const limit = await steamManualSyncThrottle(request, env, auth.row.userId);
    if (limit.limited) {
      const response = reply(429);
      response.headers.set("retry-after", String(limit.retryAfter));
      return response;
    }

    const db = await dbFor({ env });
    if (!db) return reply(503);
    const status = await syncSteamMember(steamStore(db), auth.row.userId, env.STEAM_WEB_API_KEY, {
      beforeCommit: () => auth.store.isActive(lineage),
    });
    return reply(syncStatus[status]);
  } catch {
    console.warn("Steam sync request failed");
    return reply(503);
  }
}
