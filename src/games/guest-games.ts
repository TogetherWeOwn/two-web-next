import { z } from "zod";
import type { AccountGameLists, GameListKind } from "./account-lists";
import { type OfferSelection, offerKey } from "./offer-selection";

/** One saved edition: a store offer of one game, identified by `guestGameKey`, never by title. */
export type GuestGame = Omit<OfferSelection, "gameId"> & {
  slug: string;
  name: string;
  edition: string | null;
  platform: string | null;
};
/** A product sold in two regions is two editions, as in the account's saved editions. */
export const guestGameKey = (game: Omit<OfferSelection, "gameId">) =>
  `${offerKey(game)}:${game.region}`;
export const GUEST_GAMES_PATH = "/saved-games";
/** Where sign-in returns a visitor with saved games: the copy offer on their profile. */
export const GUEST_COPY_OFFER = "/profile#saved-games";
export const GUEST_COPY_DECLINED = "/profile?guest-copy=no#saved-games";
const saved = z.object({
  store: z.string().regex(/^[a-z]+$/),
  productId: z.string().regex(/^[\w-]+$/),
  region: z.string(),
  slug: z.string(),
  name: z.string(),
  edition: z.string().nullable(),
  platform: z.string().nullable(),
});

/** One saved edition from its own cookie value, or null when it is not one. */
export function guestGameFrom(raw: string | null): GuestGame | null {
  if (raw === null) return null;
  try {
    return saved.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

export type GuestCopyAccount = {
  read: (memberId: string) => Promise<Pick<AccountGameLists, GameListKind | "hidden">>;
  find: (slug: string) => Promise<number | null>;
  add: (memberId: string, igdbId: number) => Promise<"added" | "kept" | "refused">;
};

/**
 * Adds the games of the editions a member chose to their wishlist, once per game.
 * The account list holds games, not editions. Only games on no account list are added;
 * an entry the member made, even while the copy runs, keeps its list, date and alert.
 * An empty choice is a refusal and touches nothing.
 */
export async function copyGuestGames(
  account: GuestCopyAccount,
  memberId: string,
  games: readonly GuestGame[],
  chosen: ReadonlySet<string>,
): Promise<{ copied: string[]; kept: string[]; failed: string[] }> {
  const result = { copied: [] as string[], kept: [] as string[], failed: [] as string[] };
  const slugs = new Set(games.filter((game) => chosen.has(guestGameKey(game))).map((g) => g.slug));
  if (slugs.size === 0) return result;
  const lists = await account.read(memberId);
  for (const game of [...lists.wishlist, ...lists.ignored, ...lists.hidden])
    slugs.delete(game.slug);
  for (const slug of slugs) {
    const igdbId = await account.find(slug);
    const outcome = igdbId === null ? "refused" : await account.add(memberId, igdbId);
    ({ added: result.copied, kept: result.kept, refused: result.failed })[outcome].push(slug);
  }
  return result;
}
