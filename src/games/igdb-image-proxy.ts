import {
  durationSince,
  type IgdbImageObservation,
  recordIgdbImage,
} from "../http/request-observation";
import { IGDB_IMAGE_PATH, IGDB_IMAGE_UPSTREAM, parseIgdbImagePath } from "./igdb-images";

const cacheControl = "public, max-age=2592000, immutable";
const upstreamTimeout = 8_000;
const recoveryDelay = 4_000;
const maxCachedImageBytes = 2 * 1024 * 1024;
// Cap recovery fetches and their upstream body transfers per Worker isolate.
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

async function cacheCompleteImage(
  cache: Pick<Cache, "put">,
  key: Request,
  response: Response,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxCachedImageBytes) return;
      chunks.push(value);
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  // Publish only after EOF. A rejected Cache.put can leave a partial entry
  // if it receives an upstream stream that later errors or is aborted.
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  await cache.put(key, new Response(body, response));
}

async function fetchImage(
  suffix: string,
  request: Request,
  isUsable: (response: Response) => boolean,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response | null> {
  if (request.signal.aborted) return null;
  const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(upstreamTimeout)]);
  const attempt = (controller: AbortController) =>
    fetch(IGDB_IMAGE_UPSTREAM + suffix, {
      method: request.method,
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
  let slotHeld = true;
  const release = () => {
    if (!slotHeld) return;
    slotHeld = false;
    activeRecoveries--;
  };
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
    const cleanup = loser.then((response) => response?.body?.cancel()).catch(() => undefined);
    if (winner.primary) {
      waitUntil(cleanup.then(release));
      return winner.response;
    }

    waitUntil(cleanup);
    const response = winner.response;
    if (!response?.body) {
      release();
      return response;
    }
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    // The response and cache tee share this upstream transfer. Keep the slot
    // until the source closes, errors, or is canceled.
    const transfer = response.body.pipeTo(writable, { signal: deadline });
    waitUntil(transfer.then(release, release));
    return new Response(readable, response);
  } catch (error) {
    release();
    throw error;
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
  const upstream = await fetchImage(image.suffix, request, isUsable, waitUntil);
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

  if (method === "HEAD" && upstream.body) {
    waitUntil(upstream.body.cancel().catch(() => undefined));
  }
  const response = new Response(method === "HEAD" ? null : upstream.body, { headers });
  if (method === "GET") {
    waitUntil(
      cacheCompleteImage(cache, key, response.clone()).catch((error) => {
        if (!request.signal.aborted) cacheFailure(error);
      }),
    );
  }
  return response;
}
