import {
  durationSince,
  type IgdbImageObservation,
  recordIgdbImage,
} from "../http/request-observation";
import { IGDB_IMAGE_PATH, IGDB_IMAGE_UPSTREAM, parseIgdbImagePath } from "./igdb-images";

const cacheControl = "public, max-age=2592000, immutable";
const compactCover = /^\/t_cover_small(?:_2x)?\//;
const retryCooldownMs = 1_000;

// Share only retry admission across requests in this Worker isolate.
let retryInFlight = false;
let retryAfter = 0;

function imageError(status: 404 | 502 | 503) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

function unavailableImage(suffix: string, status: 404 | 502) {
  const fallback = suffix.replace(compactCover, "/t_cover_big/");
  if (fallback === suffix) return imageError(status);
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
  openCache: () => Promise<Pick<Cache, "match" | "put">>,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> {
  const url = new URL(request.url);
  const image = parseIgdbImagePath(url.pathname);
  const { method } = request;
  if (!image || url.search || (method !== "GET" && method !== "HEAD")) return imageError(404);
  const headers = {
    "Cache-Control": cacheControl,
    "Content-Type": image.type,
    "X-Content-Type-Options": "nosniff",
  };

  const key = new Request(`${url.origin}${url.pathname}`);
  const cacheStarted = performance.now();
  let cache: Pick<Cache, "match" | "put">;
  try {
    cache = await openCache();
  } catch (error) {
    recordIgdbImage(request, {
      cache: { outcome: "error", duration_ms: durationSince(cacheStarted) },
    });
    throw error;
  }

  const cached = await cache.match(key).catch((error: unknown) => {
    cacheFailure(error);
    return null;
  });
  const hit = cached?.status === 200 && cached.headers.get("Content-Type") === image.type;
  const lookup: IgdbImageObservation["cache"] = {
    outcome: cached === null ? "error" : hit ? "hit" : "miss",
    duration_ms: durationSince(cacheStarted),
  };
  if (cached?.body && (!hit || method === "HEAD")) {
    waitUntil(cached.body.cancel().catch(() => undefined));
  }
  if (hit) {
    recordIgdbImage(request, { cache: lookup });
    return new Response(method === "HEAD" ? null : cached.body, { headers });
  }

  const upstreamStarted = performance.now();
  const fetchImage = (signal: AbortSignal) =>
    fetch(IGDB_IMAGE_UPSTREAM + image.suffix, { method, redirect: "manual", signal }).catch(
      () => null,
    );
  const deadline = AbortSignal.timeout(8_000);
  let attempt = await fetchImage(deadline);
  let retrySuppressed = false;
  if (!attempt && deadline.aborted && !compactCover.test(image.suffix)) {
    retrySuppressed = retryInFlight || Date.now() < retryAfter;
    if (!retrySuppressed) {
      retryInFlight = true;
      try {
        attempt = await fetchImage(AbortSignal.timeout(8_000));
      } finally {
        retryAfter = Date.now() + retryCooldownMs;
        retryInFlight = false;
      }
    }
  }
  const upstream = attempt;
  const upstreamDuration = durationSince(upstreamStarted);
  const usable =
    upstream?.status === 200 &&
    upstream.headers.get("Content-Type") === image.type &&
    (method === "HEAD" || upstream.body !== null);
  recordIgdbImage(request, {
    cache: lookup,
    upstream: {
      outcome: usable ? "ok" : upstream?.status === 404 ? "not_found" : "error",
      duration_ms: upstreamDuration,
    },
  });
  if (!usable) {
    if (upstream?.body) waitUntil(upstream.body.cancel().catch(() => undefined));
    if (retrySuppressed) return imageError(503);
    return unavailableImage(image.suffix, upstream?.status === 404 ? 404 : 502);
  }

  const response = new Response(method === "HEAD" ? null : upstream.body, { headers });
  if (method === "GET") waitUntil(cache.put(key, response.clone()).catch(cacheFailure));
  return response;
}
