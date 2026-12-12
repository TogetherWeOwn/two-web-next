import { createHash } from "node:crypto";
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

export function findingId({ kind, path, viewport, detail }) {
  return createHash("sha256")
    .update(`${kind}\n${path}\n${viewport}\n${String(detail).replace(/\d{4,}/g, "N")}`)
    .digest("hex")
    .slice(0, 16);
}

export function severityFor(kind, detail = "") {
  if (kind === "status" && /^5\d\d/.test(String(detail))) return "high";
  if (kind === "pageerror") return "high";
  if (kind === "axe" && /critical/.test(String(detail))) return "high";
  if (["status", "subresource", "broken-image", "write-attempt", "overflow", "axe"].includes(kind))
    return "medium";
  return "low";
}

export function mdCell(value, max = 120) {
  return String(value)
    .slice(0, max)
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`");
}
