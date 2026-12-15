import { dbFor } from "../admin/db";
import type { Env } from "../env";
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
  const steamApps = await store.steamApps(Object.keys(read.alerts));
  const lists = await withUntrackedUnpriced(read, steamApps, gdaReadClient(env));
  const emailStatus = await alertEmailStore(db).status(memberId);
  return {
    lists,
    editions,
    notSaved: url.searchParams.get("games") === "not-saved",
    alertsEnabled: accountPriceAlertsEnabled(env),
    emailEnabled: emailStatus !== "unavailable" && alertEmailEnabled(env),
    emailStatus: emailStatus === "unavailable" ? "off" : emailStatus,
  };
}
