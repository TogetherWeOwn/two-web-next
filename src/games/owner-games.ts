import { dbFor } from "../admin/db";
import type { Env } from "../env";
import { accountGameListsEnabled, accountPriceAlertsEnabled } from "./account-list-route";
import { accountGameLists } from "./account-lists";
import { alertEmailStore } from "./alert-email";
import { alertEmailEnabled } from "./alert-email-mail";

/** The owner's /profile game lists: undefined when off, null when the DB is unavailable. */
export async function ownerGamesFor(env: Env, memberId: string, url: URL) {
  if (!accountGameListsEnabled(env)) return undefined;
  const db = await dbFor({ env });
  if (!db) return null;
  const lists = await accountGameLists(db).read(memberId);
  // Keep withdrawal available while new enrollment or delivery is paused.
  const emailStatus = await alertEmailStore(db).status(memberId);
  return {
    lists,
    notSaved: url.searchParams.get("games") === "not-saved",
    alertsEnabled: accountPriceAlertsEnabled(env),
    emailEnabled: emailStatus !== "unavailable" && alertEmailEnabled(env),
    emailStatus: emailStatus === "unavailable" ? "off" : emailStatus,
  };
}
