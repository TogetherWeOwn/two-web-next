import { dbFor } from "../admin/db";
import type { Env } from "../env";
import { etagFor } from "../http/conditional";
import { accountGameListsEnabled, accountPriceAlertsEnabled } from "./account-list-route";
import { accountGameLists, withUntrackedUnpriced } from "./account-lists";
import { alertEmailStore } from "./alert-email";
import { alertEmailEnabled } from "./alert-email-mail";
import { gdaReadClient } from "./gda-read";

export async function ownerGamesFor(env: Env, memberId: string, url: URL) {
  if (!accountGameListsEnabled(env)) return undefined;
  const db = await dbFor({ env });
  if (!db) return null;
  const store = accountGameLists(db);
  const [read, editions] = await Promise.all([store.read(memberId), store.readEditions(memberId)]);
  const steamApps = await store.steamApps(memberId, Object.keys(read.alerts));
  const lists = await withUntrackedUnpriced(read, steamApps, gdaReadClient(env));
  const emailStatus = await alertEmailStore(db).status(
    memberId,
    env.ACCOUNT_GAME_RETENTION_ENABLED === "true",
  );
  // Equal counts (or two editions of the same game) don't identify a saved list.
  const gamesVersion = await etagFor(
    JSON.stringify([
      memberId,
      lists.wishlist,
      lists.ignored,
      lists.hidden,
      lists.owned,
      lists.alerts,
      editions,
    ]),
    "SHA-256",
  );
  return {
    // Keep the owner and lists independently verifiable while an email refresh waits for edits.
    version: `${gamesVersion}:${emailStatus}`,
    lists,
    editions,
    notSaved: url.searchParams.get("games") === "not-saved",
    alertsEnabled: accountPriceAlertsEnabled(env),
    emailEnabled: emailStatus !== "unavailable" && alertEmailEnabled(env),
    emailStatus: emailStatus === "unavailable" ? "off" : emailStatus,
  };
}
