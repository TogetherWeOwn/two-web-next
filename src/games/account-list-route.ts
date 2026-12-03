import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { type GameListKind, isGameListKind } from "./account-lists";

// POST /account/games: the signed-in account adds, moves or removes one
// catalog game on its own wishlist or ignore list. Flag-off by default.
export const ACCOUNT_GAME_LIST_PATH = "/account/games";
export const ACCOUNT_GAMES_ANCHOR = "/profile#account-games";
const MAX_BODY_BYTES = 512;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function accountGameListsEnabled(env: Pick<Env, "ACCOUNT_GAME_LISTS_ENABLED">) {
  return env.ACCOUNT_GAME_LISTS_ENABLED === "true";
}

export function kitAccountGameListFamily(env: Pick<Env, "ACCOUNT_GAME_LISTS_ENABLED">) {
  return {
    flag: accountGameListsEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: ACCOUNT_GAME_LIST_PATH, enabled: true, reads: "public" }],
  } as const;
}

export type AccountGameListDeps = {
  /** Session account id, or the HTTP status to refuse with. */
  principal: () => Promise<string | number>;
  /** A throttle refusal response, or null to continue. */
  limit: (memberId: string) => Promise<Response | null>;
  /** Resolve a published catalog game by slug. */
  find: (slug: string) => Promise<number | null>;
  set: (memberId: string, igdbId: number, list: GameListKind | null) => Promise<boolean>;
};

function reply(status: number, location?: string) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (location) headers.set("location", location);
  return new Response(null, { status, headers });
}

/** Accept a bare slug, a /games/<slug> path or a same-site game URL. */
export function gameSlugFrom(value: string, origin: string): string | null {
  const raw = value.trim();
  if (raw.length === 0 || raw.length > 200) return null;
  if (slugPattern.test(raw) && raw.length <= 55) return raw;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const match = /^\/games\/([^/]+)\/?$/.exec(url.pathname);
  const slug = match?.[1];
  return slug && slug.length <= 55 && slugPattern.test(slug) ? slug : null;
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return null;
  const body = await request.text();
  return body.length > MAX_BODY_BYTES ? null : new URLSearchParams(body);
}

export async function handleAccountGameList(
  request: Request,
  env: Pick<Env, "APP_URL" | "ACCOUNT_GAME_LISTS_ENABLED" | "SESSION_SECRET">,
  deps: AccountGameListDeps,
): Promise<Response> {
  if (!accountGameListsEnabled(env)) return reply(404);
  const origin = env.APP_URL.replace(/\/$/, "");
  const url = new URL(request.url);
  if (
    url.origin !== origin ||
    url.pathname !== ACCOUNT_GAME_LIST_PATH ||
    (url.protocol !== "https:" && !fixtureOrigin(env.APP_URL))
  )
    return reply(404);
  if (request.method !== "POST") return reply(405);
  if (request.headers.get("origin") !== origin) return reply(403);
  if (!env.SESSION_SECRET) return reply(503);
  try {
    const form = await readForm(request);
    const listValue = form?.get("list");
    const list = listValue === "none" ? null : isGameListKind(listValue) ? listValue : undefined;
    const slug = gameSlugFrom(form?.get("game") ?? "", origin);
    if (list === undefined || !slug) return reply(303, `/profile?games=not-saved#account-games`);
    const memberId = await deps.principal();
    if (typeof memberId === "number") return reply(memberId);
    const limited = await deps.limit(memberId);
    if (limited) return limited;
    const igdbId = await deps.find(slug);
    const saved = igdbId !== null && (await deps.set(memberId, igdbId, list));
    return reply(303, saved ? ACCOUNT_GAMES_ANCHOR : "/profile?games=not-saved#account-games");
  } catch {
    console.warn("Account game list request failed");
    return reply(503);
  }
}
