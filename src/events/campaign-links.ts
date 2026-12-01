import { loginUrl } from "../islands/contracts";

export const FACEBOOK_EVENT_SOURCE = "fb_page_event";
export type FacebookEventSource = typeof FACEBOOK_EVENT_SOURCE;

export function facebookEventSource(query: URLSearchParams): FacebookEventSource | undefined {
  return query.get("source") === FACEBOOK_EVENT_SOURCE ? FACEBOOK_EVENT_SOURCE : undefined;
}

export function eventJoinHref(
  destination: "/join" | "/join/discord",
  returnTo: string,
  source?: FacebookEventSource,
): string {
  const href =
    destination === "/join/discord"
      ? loginUrl(returnTo)
      : `/join?next=${encodeURIComponent(returnTo)}`;
  return source ? `${href}${href.includes("?") ? "&" : "?"}source=${source}` : href;
}
