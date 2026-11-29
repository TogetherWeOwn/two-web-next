import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { PRODUCTION_APEX } from "../http/robots";
import { POLICY_VERSION } from "../privacy";
import { STEAM_CALLBACK_PATH } from "./provider";

export const STEAM_LOGIN_PATH = "/auth/steam/login";
export const STEAM_UNLINK_PATH = "/auth/steam/unlink";
export const STEAM_CONSENT_PATH = "/auth/steam/consent";
export const STEAM_SYNC_PATH = "/auth/steam/sync";

export const KIT_STEAM_ROUTES = [
  { method: "GET", path: STEAM_LOGIN_PATH },
  { method: "GET", path: STEAM_CALLBACK_PATH },
  { method: "POST", path: STEAM_UNLINK_PATH },
  { method: "POST", path: STEAM_CONSENT_PATH },
  { method: "POST", path: STEAM_SYNC_PATH },
].map((route) => ({ ...route, enabled: true, reads: "public" }) as const);

export function steamLinkingOrigin(env: Pick<Env, "APP_URL" | "STEAM_LINKING_ENABLED">) {
  if (env.STEAM_LINKING_ENABLED !== "true") return undefined;
  const local = fixtureOrigin(env.APP_URL);
  if (local) return local;
  try {
    const app = new URL(env.APP_URL);
    if (
      app.protocol !== "https:" ||
      (env.APP_URL !== app.origin && env.APP_URL !== `${app.origin}/`)
    )
      return undefined;
    if (app.hostname === PRODUCTION_APEX && POLICY_VERSION < 10) return undefined;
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
  synced: "Steam library and playtime synced.",
  sync_wait: "Sync needs to be on. If you just started a sync, wait a minute before trying again.",
  sync_private:
    "Steam did not share your library. Check your Game details visibility on Steam, then try again.",
  unavailable: "Steam account settings are temporarily unavailable. Try again shortly.",
} as const;

export type SteamNotice = keyof typeof steamNotices;
