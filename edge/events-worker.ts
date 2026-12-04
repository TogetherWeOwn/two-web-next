import {
  EVENTS_EDGE_EXPIRY,
  EVENTS_EDGE_TTL_MS,
  isEventsEdgeRequest,
  isEventsHtml,
} from "../src/events/edge-cache-policy";
import { selectRequestId } from "../src/http/request-log";

type Env = {
  APP_URL: string;
  CACHE_ENABLED: string;
  ORIGIN: Fetcher;
  CF_VERSION_METADATA?: { id?: string };
};

const CACHE_STATUS = "x-two-events-cache";
const VERSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VARIANTS = new Set([
  "cookie",
  "x-two-island",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "purpose",
  "sec-purpose",
  "x-moz",
]);

function freshSeconds(response: Response, now = Date.now()): number {
  const raw = response.headers.get(EVENTS_EDGE_EXPIRY);
  if (!raw || !/^\d{13}$/.test(raw)) return 0;
  const remaining = Number(raw) - now;
  return remaining > 0 && remaining <= EVENTS_EDGE_TTL_MS ? Math.floor(remaining / 1000) : 0;
}

function canReuse(response: Response): boolean {
  return (
    isEventsHtml(response) &&
    response.headers.get("x-two-renderer") === "kit" &&
    !response.headers.has("clear-site-data") &&
    !response.headers.has("content-encoding") &&
    !response.headers.has("content-range") &&
    (response.headers.get("vary") ?? "")
      .split(",")
      .every((name) => VARIANTS.has(name.trim().toLowerCase()))
  );
}

function publicResponse(response: Response, status: "HIT" | "MISS", request: Request): Response {
  const headers = new Headers(response.headers);
  headers.delete(EVENTS_EDGE_EXPIRY);
  headers.delete("age");
  headers.delete("cdn-cache-control");
  headers.delete("cloudflare-cdn-cache-control");
  headers.set("cache-control", "private, no-store");
  headers.set(CACHE_STATUS, status);
  if (status === "HIT") headers.set("x-request-id", selectRequestId(request.headers.get("cf-ray")));
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: Pick<ExecutionContext, "waitUntil">,
  ): Promise<Response> {
    const version = env.CF_VERSION_METADATA?.id;
    if (
      env.CACHE_ENABLED !== "true" ||
      !version ||
      !VERSION_ID.test(version) ||
      !isEventsEdgeRequest(request, env.APP_URL)
    )
      return env.ORIGIN.fetch(request);

    // The URL and request headers are canonical. Partition stored bytes by
    // Worker version so rolling the edge code forward or back cannot reuse
    // entries written under a different cache policy.
    const key = new Request(`${env.APP_URL}/events?__two_edge=${version}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open("two-events-html");
      const hit = await cache.match(key);
      if (hit && canReuse(hit) && freshSeconds(hit)) return publicResponse(hit, "HIT", request);
    } catch {
      console.warn("events edge cache read unavailable");
    }

    const response = await env.ORIGIN.fetch(request);
    const ttl = freshSeconds(response);
    if (!cache || !ttl || !canReuse(response)) return response;

    const stored = response.clone();
    const headers = new Headers(stored.headers);
    headers.delete("x-request-id");
    // Both Cache API calls use the same header-free key. Keep Vary for the
    // browser and to validate the stored response before using it.
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.set("cache-control", `public, max-age=${ttl}, must-revalidate`);
    ctx.waitUntil(
      cache.put(key, new Response(stored.body, { headers })).catch(() => {
        console.warn("events edge cache write unavailable");
      }),
    );
    return publicResponse(response, "MISS", request);
  },
};
