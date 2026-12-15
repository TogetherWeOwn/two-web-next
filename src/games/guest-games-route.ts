import { z } from "zod";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { clearedCookieHeader, readSignedCookie, signedCookieHeader } from "../http/signed-cookie";
import type { AccountGameLists, GameListKind } from "./account-lists";
import { accountGameListsEnabled, gameSlugFrom } from "./account-list-route";
import { copyGuestGames, GUEST_GAMES_PATH, type GuestCopyAccount, guestGames } from "./guest-games";
import { MAX_GAME_NAME_CHARS } from "./igdb";
import { gameOfferHref } from "./offer-selection";
import { gameSlugFromPath } from "./routes";

const GUEST_GAMES_COOKIE = "__Host-two_guest_games";
const MAX_COOKIE_CHARS = 3_800;
/** Fits a save of the longest catalog name, percent-encoded at up to 9 characters each. */
const MAX_BODY_BYTES = 8_192;
/** A guest list lasts 365 days after its last save or removal; each change starts a new period. */
export const GUEST_GAMES_TTL_SECONDS = 365 * 24 * 60 * 60;

type Flags = Parameters<typeof accountGameListsEnabled>[0];

/** Guest saves share the account lists' flag and its privacy check before activation. */
export function kitGuestGamesFamily(env: Flags) {
  return {
    flag: accountGameListsEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: GUEST_GAMES_PATH, enabled: true, reads: "public" }],
  } as const;
}

/** The guest list in this request's cookie, and the cookie to send back after a change. */
export async function guestCookie(request: Request, secret: string | undefined) {
  const stored = secret ? await readSignedCookie(request, GUEST_GAMES_COOKIE, secret) : null;
  let written: string | undefined;
  const list = guestGames(() => ({
    getItem: () => stored,
    setItem: (_key, value) => {
      if (!secret || encodeURIComponent(value).length > MAX_COOKIE_CHARS)
        throw new RangeError("Saved games do not fit in the cookie");
      written = value;
    },
  }));
  const changedCookie = async () => {
    if (!secret || written === undefined) return null;
    if (list.read().games.length === 0) return clearedCookieHeader(GUEST_GAMES_COOKIE);
    return signedCookieHeader(GUEST_GAMES_COOKIE, written, secret, GUEST_GAMES_TTL_SECONDS);
  };
  return { list, changedCookie };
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
  const { games } = (await guestCookie(request, secret)).list.read();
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
  const { list, changedCookie } = await guestCookie(request, env.SESSION_SECRET);
  const intent = form.get("intent");
  if (intent === "save") {
    const slug = gameSlugFrom(form.get("game") ?? "", origin);
    const parsed = savedOffer.safeParse(Object.fromEntries(form));
    if (!slug || !parsed.success) return reply(400);
    const { offer, ...rest } = parsed.data;
    const [store = "", productId = ""] = offer.split(":");
    list.save({ ...rest, store, productId, slug });
    const back = `${gameOfferHref(slug, { store, productId, region: rest.region })}&saved=${encodeURIComponent(offer)}#saved-games`;
    return reply(303, back, await changedCookie());
  }
  if (intent === "remove") {
    const back = returnPath(form.get("return"), origin);
    const key = form.get("offer");
    if (!back || !key) return reply(400);
    list.remove(key);
    return reply(303, back, await changedCookie());
  }
  if (intent === "copy") {
    try {
      const memberId = await deps.principal();
      if (typeof memberId !== "string")
        return typeof memberId === "number" ? reply(memberId) : memberId;
      const chosen = new Set(form.getAll("offer"));
      const games = list.read().games;
      const { failed } = await copyGuestGames(await deps.account(), memberId, games, chosen);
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
