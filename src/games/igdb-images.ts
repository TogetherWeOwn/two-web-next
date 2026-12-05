export const IGDB_IMAGE_PATH = "/igdb-images";
const upstreamBase = "https://images.igdb.com/igdb/image/upload";
const filename =
  /^\/(t_cover_(?:big|small(?:_2x)?)|t_logo_med|t_screenshot_med|t_1080p)\/[a-z0-9]{1,32}\.(jpg|webp|png|avif)$/;
const types = {
  jpg: "image/jpeg",
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
} as const;
const cacheControl = "public, max-age=2592000, immutable";

function parseImagePath(path: string) {
  if (!path.startsWith(`${IGDB_IMAGE_PATH}/`)) return;
  const suffix = path.slice(IGDB_IMAGE_PATH.length);
  const match = filename.exec(suffix);
  if (match?.[0] !== suffix) return;
  const [, size, extension] = match;
  if (extension === "avif" && size !== "t_logo_med" && size !== "t_screenshot_med") return;
  return { suffix, type: types[extension as keyof typeof types] };
}

export const KIT_IGDB_IMAGE_ROUTE = {
  method: "GET",
  path: `${IGDB_IMAGE_PATH}/:size/:filename`,
  enabled: true,
  reads: "public",
  dynamic: {
    id: `${IGDB_IMAGE_PATH}/[size]/[filename]`,
    matches: (raw: string) => Boolean(parseImagePath(raw)),
  },
} as const;

export function cachedIgdbCover(value: string | null): string | null {
  if (!value?.startsWith(`${upstreamBase}/t_cover_big/`)) return null;
  const path = IGDB_IMAGE_PATH + value.slice(upstreamBase.length);
  return parseImagePath(path) ? path : null;
}

function imageError(status: 404 | 502) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

function unavailableImage(suffix: string, status: 404 | 502) {
  const fallback = suffix.replace(/^\/t_cover_small(?:_2x)?\//, "/t_cover_big/");
  if (fallback === suffix) return imageError(status);
  // A selected picture source does not fall back when its request fails.
  return new Response(null, {
    status: 307,
    headers: {
      "Cache-Control": "no-store",
      Location: IGDB_IMAGE_PATH + fallback,
    },
  });
}

function cacheFailure(error: unknown) {
  console.warn("IGDB image cache unavailable", {
    exception: error instanceof Error ? error.name : "unknown",
  });
}

export async function serveIgdbImage(
  request: Request,
  cache: Pick<Cache, "match" | "put">,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> {
  const url = new URL(request.url);
  const image = parseImagePath(url.pathname);
  const { method } = request;
  if (!image || url.search || (method !== "GET" && method !== "HEAD")) return imageError(404);
  const headers = {
    "Cache-Control": cacheControl,
    "Content-Type": image.type,
    "X-Content-Type-Options": "nosniff",
  };

  // Build the cache key and origin request without forwarding viewer headers.
  const key = new Request(`${url.origin}${url.pathname}`);
  const cached = await cache.match(key).catch(cacheFailure);
  const hit = cached?.status === 200 && cached.headers.get("Content-Type") === image.type;
  if (cached?.body && (!hit || method === "HEAD")) waitUntil(cached.body.cancel());
  // The Cache API returns an immutable response. Kit adds per-request headers.
  if (hit) return new Response(method === "HEAD" ? null : cached.body, { headers });

  const upstream = await fetch(upstreamBase + image.suffix, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!upstream) return unavailableImage(image.suffix, 502);
  if (
    upstream.status !== 200 ||
    upstream.headers.get("Content-Type") !== image.type ||
    (method === "GET" && !upstream.body)
  ) {
    if (upstream.body) waitUntil(upstream.body.cancel());
    return unavailableImage(image.suffix, upstream.status === 404 ? 404 : 502);
  }

  const response = new Response(method === "HEAD" ? null : upstream.body, { headers });
  if (method === "GET") waitUntil(cache.put(key, response.clone()).catch(cacheFailure));
  return response;
}
