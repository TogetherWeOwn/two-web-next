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
  const alertsEnabled = accountPriceAlertsEnabled(env);
  const [lists, emailStatus] = await Promise.all([
    accountGameLists(db).read(memberId),
    alertsEnabled && env.ACCOUNT_GAME_RETENTION_ENABLED === "true"
      ? alertEmailStore(db).status(memberId)
      : undefined,
  ]);
  return {
    lists,
    notSaved: url.searchParams.get("games") === "not-saved",
    alertsEnabled,
    emailEnabled: alertEmailEnabled(env),
    emailStatus,
    emailSent: url.searchParams.get("games") === "email-sent",
  };
}
