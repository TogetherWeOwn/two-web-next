// A browser fetch can request a full HTML page but discard its shell. Islands
// mark those reads explicitly. Fetch Metadata also distinguishes them from
// navigations when present, but older clients may omit it.
export function isKitNoticeDocument(request: Request, isDataRequest = false): boolean {
  if (request.method !== "GET" || isDataRequest) return false;
  const headers = request.headers;
  if (headers.has("x-two-island")) return false;
  const destination = headers.get("sec-fetch-dest");
  const mode = headers.get("sec-fetch-mode");
  if (destination !== null && destination !== "document") return false;
  if (mode !== null && mode !== "navigate") return false;
  if (/prefetch/i.test(`${headers.get("purpose") ?? ""} ${headers.get("sec-purpose") ?? ""}`))
    return false;
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return false;
  }
  return !/^\/auth(?:\/|$)/.test(path) && !/\/__data\.json$/.test(path);
}
