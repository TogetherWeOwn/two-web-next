import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { STEAM_CALLBACK_PATH } from "./provider";
import { steamSyncEnabled } from "./sync";

export const STEAM_LOGIN_PATH = "/auth/steam/login";
export const STEAM_UNLINK_PATH = "/auth/steam/unlink";
export const STEAM_CONSENT_PATH = "/auth/steam/consent";

export const KIT_STEAM_ROUTES = [
  { method: "GET", path: STEAM_LOGIN_PATH },
  { method: "GET", path: STEAM_CALLBACK_PATH },
  { method: "POST", path: STEAM_UNLINK_PATH },
  { method: "POST", path: STEAM_CONSENT_PATH },
].map((route) => ({ ...route, enabled: true, reads: "public" }) as const);

export function steamLinkingOrigin(env: Pick<Env, "APP_URL" | "STEAM_LINKING_ENABLED">) {
  if (!steamSyncEnabled(env)) return undefined;
  const local = fixtureOrigin(env.APP_URL);
  if (local) return local;
  try {
    const app = new URL(env.APP_URL);
    if (
      app.protocol !== "https:" ||
      (env.APP_URL !== app.origin && env.APP_URL !== `${app.origin}/`)
    )
      return undefined;
    return app.origin;
  } catch {
    return undefined;
  }
}

export const steamNotices = {
  linked: "Steam account linked.",
  cancelled: "Steam linking was cancelled.",
  link_failed: "We could not link your Steam account. Start again from this profile.",
  unlinked: "Steam account unlinked. Imported Steam data was deleted.",
  consent_on: "Steam sync is on. Select Sync now to import your library and playtime.",
  consent_off: "Steam sync is off. Imported Steam data was deleted.",
  community_snapshots_off:
    "Your wishlists and Steam games will be excluded from future Community counts and ranks.",
  community_snapshots_on:
    "Your wishlists and eligible synced Steam games can be included in future Community counts and ranks.",
  community_snapshots_unavailable:
    "Your Community preference could not be saved. Try again shortly.",
  synced: "Steam library and playtime synced.",
  sync_wait: "Sync needs to be on. If you just started a sync, wait a minute before trying again.",
  sync_private:
    "Steam did not share your library. Check your Game details visibility on Steam, then try again.",
  account_changed:
    "Nothing was changed. The page you used was open for a different account. Check the account shown here, then try again.",
  unavailable: "Steam account settings are temporarily unavailable. Try again shortly.",
} as const;

export type SteamNotice = keyof typeof steamNotices;
