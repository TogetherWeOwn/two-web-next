import { networkDestination } from "./affiliate";
import { steamAppId } from "./gda-parity";

/** The Steam app a store offer sells, or null for any other store. */
export function dealSteamId(deal: { store: string; href: string }) {
  return deal.store.toLowerCase() === "steam"
    ? steamAppId(networkDestination(deal.href) ?? deal.href)
    : null;
}
