import { STAGING_ORIGIN } from "../../ci/operator-constants.mjs";

export const EXPLORE_ORIGIN = STAGING_ORIGIN;

const SKIP_PREFIXES = ["/auth/", "/join/", "/discord", "/login", "/profile", "/admin", "/cdn-cgi/"];
const SKIP_SUFFIXES = [".ics", ".rss", ".json", ".xml", ".txt"];

export function crawlablePath(href, fromUrl, origin = EXPLORE_ORIGIN) {
  let url;
  try {
    url = new URL(href, fromUrl);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  if (
    SKIP_PREFIXES.some((p) => url.pathname === p.replace(/\/$/, "") || url.pathname.startsWith(p))
  )
    return null;
  if (SKIP_SUFFIXES.some((s) => url.pathname.endsWith(s))) return null;
  const page = url.searchParams.get("page");
  const keepPage =
    page !== null && /^[1-3]$/.test(page) && [...url.searchParams.keys()].length === 1;
  return url.pathname + (keepPage ? `?page=${page}` : "");
}

export function landedOffOrigin(pageUrl, origin = EXPLORE_ORIGIN) {
  let url;
  try {
    url = new URL(pageUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.origin !== origin;
}
