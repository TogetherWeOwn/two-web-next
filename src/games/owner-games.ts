import { dbFor } from "../admin/db";
import type { Env } from "../env";
import { accountGameListsEnabled } from "./account-list-route";
import { accountGameLists } from "./account-lists";

/** The owner's /profile game lists: undefined when off, null when the DB is unavailable. */
export async function ownerGamesFor(env: Env, memberId: string, url: URL) {
  if (!accountGameListsEnabled(env)) return undefined;
  const db = await dbFor({ env });
  if (!db) return null;
  const store = accountGameLists(db);
  // Purge entries hidden by delisting: the owner cannot see or remove them.
  await store.remove(memberId);
  const lists = await store.read(memberId);
  return { lists, notSaved: url.searchParams.get("games") === "not-saved" };
}
