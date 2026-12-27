/** Shared by the pages and the browser script. Keep it free of server imports. */

export const SOCKET_PATH = "/api/discord-live/v1";

/** `X-Two-Island` value of a page that the script fetches again in the background. */
export const LIVE_ISLAND = "live";

export function isLiveRefresh(request: Request): boolean {
  return request.headers.get("x-two-island") === LIVE_ISLAND;
}

/** The age of the bot's last picture, for example "12 s" or "3 min". */
export function ageLabel(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}
