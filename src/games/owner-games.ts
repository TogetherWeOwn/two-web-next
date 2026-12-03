import { dbFor } from "../admin/db";
import type { Env } from "../env";
import { accountGameListsEnabled } from "./account-list-route";
import { accountGameLists } from "./account-lists";

const PURGE_LOCAL = "accountGamesPurge";

/** The owner's /profile game lists: undefined when off, null when the DB is unavailable. */
export async function ownerGamesFor(env: Env, memberId: string, url: URL, locals: object) {
  if (!accountGameListsEnabled(env)) return undefined;
  const db = await dbFor({ env });
  if (!db) return null;
  const store = accountGameLists(db);
  const lists = await store.read(memberId);
  // Entries hidden by delisting cannot be seen or removed by the owner. The
  // member-read boundary refuses writes, so the purge waits for its release.
  (locals as Record<string, unknown>)[PURGE_LOCAL] = () => store.remove(memberId);
  return { lists, notSaved: url.searchParams.get("games") === "not-saved" };
}

/** Post-release: run a queued owner purge only for a released 200, consuming the queue either way. */
export async function purgeQueuedHiddenGames(locals: unknown, status: number): Promise<void> {
  if (!locals || typeof locals !== "object") return;
  const bag = locals as Record<string, unknown>;
  const purge = bag[PURGE_LOCAL] as (() => Promise<void>) | undefined;
  delete bag[PURGE_LOCAL];
  // The page is already served; a failed purge waits for the next view or write.
  if (purge && status === 200) await purge().catch(() => {});
}
