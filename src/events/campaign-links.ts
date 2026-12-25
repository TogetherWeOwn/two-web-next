import { loginUrl } from "../islands/contracts";

export const FACEBOOK_EVENT_SOURCE = "fb_page_event";
export type FacebookEventSource = typeof FACEBOOK_EVENT_SOURCE;

export function facebookEventSource(query: URLSearchParams): FacebookEventSource | undefined {
  return query.get("source") === FACEBOOK_EVENT_SOURCE ? FACEBOOK_EVENT_SOURCE : undefined;
}

/** Sign-in cannot carry a campaign source, so campaign visitors go to the join page. */
export function eventJoinHref(
  destination: "/join" | "/auth/discord",
  returnTo: string,
  source?: FacebookEventSource,
): string {
  if (destination === "/auth/discord" && !source) return loginUrl(returnTo);
  const href = `/join?next=${encodeURIComponent(returnTo)}`;
  return source ? `${href}&source=${source}` : href;
}
