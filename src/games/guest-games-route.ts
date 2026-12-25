import { z } from "zod";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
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
  guestGameFrom,
} from "./guest-games";
import { MAX_GAME_NAME_CHARS } from "./igdb";
import { gameOfferHref, offerKey } from "./offer-selection";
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

const cookieName = (game: Pick<GuestGame, "store" | "productId">) =>
  `${GUEST_GAME_COOKIE}${game.store}_${game.productId}`;

type Flags = Parameters<typeof accountGameListsEnabled>[0];

/** Guest saves share the account lists' flag and its privacy check before activation. */
export function kitGuestGamesFamily(env: Flags) {
  return {
    flag: accountGameListsEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: GUEST_GAMES_PATH, enabled: true, reads: "public" }],
  } as const;
}

/** The editions saved in this request's cookies, and how much of the Cookie header they use. */
export async function guestGames(request: Request, secret: string | undefined) {
  const header = request.headers.get("cookie");
  const names = new Set(
    (header ?? "")
      .split(";")
      .map((pair) => pair.split("=", 1)[0]?.trim() ?? "")
      .filter((name) => name.startsWith(GUEST_GAME_COOKIE)),
  );
  const games: GuestGame[] = [];
  let chars = 0;
  for (const [name, encoded] of signedCookiePairs(header, names)) {
    chars += name.length + encoded.length + 2;
    const game = secret
      ? guestGameFrom(await verifySignedCookie(encoded, secret, "tolerant"))
      : null;
    if (game && cookieName(game) === name) games.push(game);
  }
  return { games, chars };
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

function reply(status: number, location?: string, cookie?: string | null) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (location) headers.set("location", location);
  if (cookie) headers.append("set-cookie", cookie);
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
    url.pathname !== GUEST_GAMES_PATH ||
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
  const listed = new Set(saved.games.map(offerKey));
  if (intent === "save") {
    const slug = gameSlugFrom(form.get("game") ?? "", origin);
    const parsed = savedOffer.safeParse(Object.fromEntries(form));
    if (!slug || !parsed.success) return reply(400);
    const { offer, ...rest } = parsed.data;
    const [store = "", productId = ""] = offer.split(":");
    const game = { ...rest, store, productId, slug };
    const back = `${gameOfferHref(slug, { store, productId, region: rest.region })}&saved=${encodeURIComponent(offer)}#saved-games`;
    if (listed.has(offer)) return reply(303, back);
    const cookie = await signedCookieHeader(
      cookieName(game),
      JSON.stringify(game),
      env.SESSION_SECRET,
      GUEST_GAMES_TTL_SECONDS,
    );
    const pair = cookie.slice(0, cookie.indexOf(";"));
    return reply(303, back, saved.chars + pair.length + 2 > MAX_COOKIE_CHARS ? null : cookie);
  }
  if (intent === "remove") {
    const back = returnPath(form.get("return"), origin);
    const key = form.get("offer");
    if (!back || !key) return reply(400);
    const game = saved.games.find((entry) => offerKey(entry) === key);
    return reply(303, back, game ? clearedCookieHeader(cookieName(game)) : null);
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
