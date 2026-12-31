import { z } from "zod";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { decodeRoutePath } from "../http/path";
import {
  clearedCookieHeader,
  signedCookieHeader,
  signedCookiePairs,
  verifySignedCookie,
} from "../http/signed-cookie";
import type { AccountGameLists, GameListKind } from "./account-lists";
import { accountGameListsEnabled, gameSlugFrom } from "./account-list-route";
import {
  copyGuestGames,
  GUEST_GAMES_PATH,
  type GuestCopyAccount,
  type GuestGame,
  guestGameKey,
} from "./guest-games";
import { MAX_GAME_NAME_CHARS } from "./igdb";
import { gameOfferHref } from "./offer-link";
import { gameSlugFromPath } from "./routes";

/**
 * Each saved edition is its own cookie, so two tabs that change different editions at once
 * never overwrite each other's change.
 */
const GUEST_GAME_COOKIE = "__Host-two_guest_games_";
/** The most the guest cookies may add to this site's Cookie header together. */
const MAX_COOKIE_CHARS = 3_800;
/** Fits a save of the longest catalog name, percent-encoded at up to 9 characters each. */
const MAX_BODY_BYTES = 8_192;
/** A saved edition lasts 365 days after it was saved. */
export const GUEST_GAMES_TTL_SECONDS = 365 * 24 * 60 * 60;

const cookieName = (game: Pick<GuestGame, "store" | "productId" | "region">) =>
  `${GUEST_GAME_COOKIE}${game.store}_${game.productId}_${game.region}`;

const savedGame = z.object({
  store: z.string().regex(/^[a-z]+$/),
  productId: z.string().regex(/^[\w-]+$/),
  region: z.string(),
  slug: z.string(),
  name: z.string(),
  edition: z.string().nullable(),
  platform: z.string().nullable(),
});

/** One saved edition from its own cookie value, or null when it is not one. */
function guestGameFrom(raw: string | null): GuestGame | null {
  if (raw === null) return null;
  try {
    return savedGame.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

/** How long a save's landing address may report on it. Later the address says nothing. */
const SAVE_RESULT_SECONDS = 60;

/**
 * The result the save that just landed here wrote in its address: `sent` when its cookie
 * was sent, `full` when there was no room. Only the save's own redirect is a same-origin
 * request, so an address that was shared, typed or bookmarked reports nothing.
 */
export function saveResult(request: Request, url: URL) {
  if (request.headers.get("sec-fetch-site") !== "same-origin") return null;
  const [, result, at] = url.searchParams.get("saved")?.match(/^(sent|full)-(\d+)$/) ?? [];
  if (!result || Math.abs(Date.now() / 1000 - Number(at)) > SAVE_RESULT_SECONDS) return null;
  return result as "sent" | "full";
}

type Flags = Parameters<typeof accountGameListsEnabled>[0];

/** Guest saves share the account lists' flag and its privacy check before activation. */
export function kitGuestGamesFamily(env: Flags) {
  return {
    flag: accountGameListsEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: GUEST_GAMES_PATH, enabled: true, reads: "public" }],
  } as const;
}

/**
 * The editions saved in this request's cookies, how much of the Cookie header they use, and
 * the guest cookies that no longer read as one, such as those signed before a secret change.
 */
export async function guestGames(request: Request, secret: string | undefined) {
  const header = request.headers.get("cookie");
  const names = new Set(
    (header ?? "")
      .split(";")
      .map((pair) => pair.split("=", 1)[0]?.trim() ?? "")
      .filter((name) => name.startsWith(GUEST_GAME_COOKIE)),
  );
  const games: GuestGame[] = [];
  const unreadable: { name: string; chars: number }[] = [];
  let chars = 0;
  for (const [name, encoded] of signedCookiePairs(header, names)) {
    const size = name.length + encoded.length + 2;
    const game = secret
      ? guestGameFrom(await verifySignedCookie(encoded, secret, "tolerant"))
      : null;
    if (game && cookieName(game) === name) {
      games.push(game);
      chars += size;
    } else unreadable.push({ name, chars: size });
  }
  return { games, chars, unreadable };
}

/**
 * The owner's guest games on /profile. The copy is offered while any of them is on no
 * account list, unless the owner just declined it.
 */
export async function ownerGuestGames(
  request: Request,
  secret: string | undefined,
  account: { lists: Pick<AccountGameLists, GameListKind | "hidden"> },
  url: URL,
) {
  const { games } = await guestGames(request, secret);
  if (games.length === 0) return null;
  const { wishlist, ignored, hidden } = account.lists;
  const kept = new Set([...wishlist, ...ignored, ...hidden].map((game) => game.slug));
  const declined = url.searchParams.get("guest-copy") === "no";
  return { games, offer: !declined && games.some((game) => !kept.has(game.slug)) };
}

const label = z
  .string()
  .max(60)
  .transform((value) => value || null);
const savedOffer = z.object({
  offer: z.string().regex(/^[a-z]+:[\w-]+$/),
  region: z.string().regex(/^[a-z]{2}$/),
  name: z.string().min(1).max(MAX_GAME_NAME_CHARS),
  edition: label,
  platform: label,
});

type GuestGamesDeps = {
  principal: () => Promise<string | number | Response>;
  account: () => Promise<GuestCopyAccount>;
  /** The per-client form budget that saving and removing share; a refusal to send, or null. */
  limit: () => Promise<Response | null>;
};

function reply(status: number, location?: string, cookies: string[] = []) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (location) headers.set("location", location);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status, headers });
}

/** A page on this site that shows the guest list: a game page or the owner's profile. */
function returnPath(value: string | null, origin: string) {
  if (!value?.startsWith("/") || value.startsWith("//")) return null;
  const url = URL.parse(value, origin);
  if (url?.origin !== origin) return null;
  if (url.pathname !== "/profile" && !gameSlugFromPath(url.pathname)) return null;
  url.searchParams.delete("saved");
  return `${url.pathname}${url.search}#saved-games`;
}

export async function handleGuestGames(
  request: Request,
  env: Pick<Env, "APP_URL" | "SESSION_SECRET"> & Flags,
  deps: GuestGamesDeps,
): Promise<Response> {
  if (!accountGameListsEnabled(env)) return reply(404);
  const origin = env.APP_URL.replace(/\/$/, "");
  const url = new URL(request.url);
  if (
    url.origin !== origin ||
    decodeRoutePath(url.pathname) !== GUEST_GAMES_PATH ||
    (url.protocol !== "https:" && !fixtureOrigin(env.APP_URL))
  )
    return reply(404);
  if (request.method !== "POST") return reply(405);
  if (request.headers.get("origin") !== origin) return reply(403);
  if (!env.SESSION_SECRET) return reply(503);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const body =
    type === "application/x-www-form-urlencoded" && (await readCappedBody(request, MAX_BODY_BYTES));
  if (!body || body.truncated) return reply(400);
  const form = new URLSearchParams(body.text);
  const intent = form.get("intent");
  if (intent === "save" || intent === "remove") {
    const limited = await deps.limit();
    if (limited) return limited;
  }
  const saved = await guestGames(request, env.SESSION_SECRET);
  const listed = new Set(saved.games.map(guestGameKey));
  if (intent === "save") {
    const slug = gameSlugFrom(form.get("game") ?? "", origin);
    const parsed = savedOffer.safeParse(Object.fromEntries(form));
    if (!slug || !parsed.success) return reply(400);
    const { offer, ...rest } = parsed.data;
    const [store = "", productId = ""] = offer.split(":");
    const game = { ...rest, store, productId, slug };
    const back = gameOfferHref(slug, game);
    if (listed.has(guestGameKey(game))) return reply(303, `${back}#saved-games`);
    const cookie = await signedCookieHeader(
      cookieName(game),
      JSON.stringify(game),
      env.SESSION_SECRET,
      GUEST_GAMES_TTL_SECONDS,
    );
    const landing = (result: "sent" | "full") =>
      `${back}&saved=${result}-${Math.floor(Date.now() / 1000)}#saved-games`;
    const room = MAX_COOKIE_CHARS - saved.chars - cookie.indexOf(";") - 2;
    if (room < 0) return reply(303, landing("full"));
    // This save replaces its own unreadable cookie. The others go only when it needs their room.
    const others = saved.unreadable.filter(({ name }) => name !== cookieName(game));
    const crowded = others.reduce((sum, { chars }) => sum + chars, 0) > room;
    return reply(303, landing("sent"), [
      cookie,
      ...(crowded ? others.map(({ name }) => clearedCookieHeader(name)) : []),
    ]);
  }
  if (intent === "remove") {
    const back = returnPath(form.get("return"), origin);
    const key = form.get("offer");
    if (!back || !key) return reply(400);
    const game = saved.games.find((entry) => guestGameKey(entry) === key);
    return reply(303, back, game ? [clearedCookieHeader(cookieName(game))] : []);
  }
  if (intent === "copy") {
    try {
      const memberId = await deps.principal();
      if (typeof memberId !== "string")
        return typeof memberId === "number" ? reply(memberId) : memberId;
      const chosen = new Set(form.getAll("offer"));
      const { failed } = await copyGuestGames(await deps.account(), memberId, saved.games, chosen);
      return reply(
        303,
        failed.length ? "/profile?games=not-saved#account-games" : "/profile#account-games",
      );
    } catch {
      console.warn("Guest game copy failed");
      return reply(503);
    }
  }
  return reply(400);
}
