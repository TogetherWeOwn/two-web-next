import { z } from "zod";
import type { AccountGameLists, GameListKind } from "./account-lists";
import { type OfferSelection, offerKey } from "./offer-selection";

/** One saved edition: a store offer of one game, identified by `offerKey`, never by title. */
export type GuestGame = Omit<OfferSelection, "gameId"> & {
  slug: string;
  name: string;
  edition: string | null;
  platform: string | null;
};
export type GuestGameList = { games: readonly GuestGame[]; persisted: boolean };

export const GUEST_GAMES_KEY = "two.guest-games.v1";
export const GUEST_GAMES_PATH = "/saved-games";
/** Where sign-in returns a visitor with saved games: the copy offer on their profile. */
export const GUEST_COPY_OFFER = "/profile#saved-games";
export const GUEST_COPY_DECLINED = "/profile?guest-copy=no#saved-games";
const saved = z.array(
  z.object({
    store: z.string().regex(/^[a-z]+$/),
    productId: z.string().regex(/^[\w-]+$/),
    region: z.string(),
    slug: z.string(),
    name: z.string(),
    edition: z.string().nullable(),
    platform: z.string().nullable(),
  }),
);

function parse(raw: string | null): GuestGame[] {
  if (raw === null) return [];
  try {
    return saved.safeParse(JSON.parse(raw)).data ?? [];
  } catch {
    return [];
  }
}

/**
 * The visitor's saved games in this browser only. The storage getter may throw when the
 * browser blocks site storage; the list then lives for this page only and says so.
 */
export function guestGames(storage: () => Pick<Storage, "getItem" | "setItem">) {
  let list: GuestGameList;
  try {
    list = { games: parse(storage().getItem(GUEST_GAMES_KEY)), persisted: true };
  } catch {
    list = { games: [], persisted: false };
  }
  const write = (games: GuestGame[]): GuestGameList => {
    try {
      storage().setItem(GUEST_GAMES_KEY, JSON.stringify(games));
      list = { games, persisted: true };
    } catch {
      list = { games, persisted: false };
    }
    return list;
  };
  const has = (key: string) => list.games.some((game) => offerKey(game) === key);
  return {
    read: () => list,
    save: (game: GuestGame) => (has(offerKey(game)) ? list : write([...list.games, game])),
    remove: (key: string) =>
      has(key) ? write(list.games.filter((game) => offerKey(game) !== key)) : list,
  };
}

export type GuestCopyAccount = {
  read: (memberId: string) => Promise<Pick<AccountGameLists, GameListKind | "hidden">>;
  find: (slug: string) => Promise<number | null>;
  set: (memberId: string, igdbId: number, list: GameListKind) => Promise<boolean>;
};

/**
 * Copies the games of the editions a member chose to their wishlist, once per game.
 * The account list holds games, not editions. Games already on any account list keep
 * their place. An empty choice is a refusal and touches nothing.
 */
export async function copyGuestGames(
  account: GuestCopyAccount,
  memberId: string,
  games: readonly GuestGame[],
  chosen: ReadonlySet<string>,
): Promise<{ copied: string[]; failed: string[] }> {
  const slugs = new Set(games.filter((game) => chosen.has(offerKey(game))).map((g) => g.slug));
  if (slugs.size === 0) return { copied: [], failed: [] };
  const lists = await account.read(memberId);
  for (const game of [...lists.wishlist, ...lists.ignored, ...lists.hidden])
    slugs.delete(game.slug);
  const copied: string[] = [];
  const failed: string[] = [];
  for (const slug of slugs) {
    const igdbId = await account.find(slug);
    const done = igdbId !== null && (await account.set(memberId, igdbId, "wishlist"));
    (done ? copied : failed).push(slug);
  }
  return { copied, failed };
}
