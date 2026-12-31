import {
  durationSince,
  type IgdbImageObservation,
  recordIgdbImage,
} from "../http/request-observation";
import { IGDB_IMAGE_PATH, IGDB_IMAGE_UPSTREAM, parseIgdbImagePath } from "./igdb-images";

const cacheControl = "public, max-age=2592000, immutable";
const upstreamTimeout = 8_000;
const recoveryDelay = 4_000;
// Cap duplicate in-flight requests in each Worker isolate during an outage.
const maxConcurrentRecoveries = 4;
let activeRecoveries = 0;

function imageError(status: 404 | 502) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

function unavailableImage(suffix: string, status: 404 | 502) {
  const fallback = suffix.replace(/^\/t_cover_small(?:_2x)?\//, "/t_cover_big/");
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

async function fetchImage(
  suffix: string,
  method: string,
  isUsable: (response: Response) => boolean,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response | null> {
  const deadline = AbortSignal.timeout(upstreamTimeout);
  const attempt = (controller: AbortController) =>
    fetch(IGDB_IMAGE_UPSTREAM + suffix, {
      method,
      redirect: "manual",
      signal: AbortSignal.any([deadline, controller.signal]),
    }).catch(() => null);

  const primaryController = new AbortController();
  const primary = attempt(primaryController);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), recoveryDelay);
  });
  const initial = await Promise.race([primary, stalled]);
  clearTimeout(timer);
  if (initial !== undefined) return initial;
  if (deadline.aborted || activeRecoveries >= maxConcurrentRecoveries) return primary;

  // Give the first attempt its full budget. Only a usable recovery can beat
  // an unusable first response. Both bodies keep the original deadline.
  activeRecoveries++;
  try {
    const recoveryController = new AbortController();
    const recovery = attempt(recoveryController);
    const winner = await Promise.race([
      primary.then(async (response) => {
        if (response && isUsable(response)) return { response, primary: true };
        const fallback = await recovery;
        if (fallback && isUsable(fallback)) return { response: fallback, primary: false };
        return { response: response ?? fallback, primary: response !== null };
      }),
      recovery.then(async (response) => {
        if (response && isUsable(response)) return { response, primary: false };
        const original = await primary;
        return original ? { response: original, primary: true } : { response, primary: false };
      }),
    ]);
    const loserController = winner.primary ? recoveryController : primaryController;
    const loser = winner.primary ? recovery : primary;
    loserController.abort();
    waitUntil(loser.then((response) => response?.body?.cancel()).catch(() => undefined));
    return winner.response;
  } finally {
    activeRecoveries--;
  }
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
  const isUsable = (upstream: Response) =>
    upstream.status === 200 &&
    upstream.headers.get("Content-Type") === image.type &&
    (method === "HEAD" || upstream.body !== null);
  const upstream = await fetchImage(image.suffix, method, isUsable, waitUntil);
  const upstreamDuration = durationSince(upstreamStarted);
  const usable = upstream && isUsable(upstream);
  recordIgdbImage(request, {
    cache: lookup,
    upstream: {
      outcome: usable ? "ok" : upstream?.status === 404 ? "not_found" : "error",
      duration_ms: upstreamDuration,
    },
  });
  if (!usable) {
    if (upstream?.body) waitUntil(upstream.body.cancel().catch(() => undefined));
    return unavailableImage(image.suffix, upstream?.status === 404 ? 404 : 502);
  }

  const response = new Response(method === "HEAD" ? null : upstream.body, { headers });
  if (method === "GET") waitUntil(cache.put(key, response.clone()).catch(cacheFailure));
  return response;
}
