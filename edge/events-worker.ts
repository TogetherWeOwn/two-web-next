import {
  EVENTS_EDGE_EXPIRY,
  EVENTS_EDGE_FILL,
  isEventsEdgeRequest,
} from "../src/events/edge-cache-policy";
import { selectRequestId } from "../src/http/request-log";

type Env = {
  APP_URL: string;
  ORIGIN: Fetcher;
  CF_VERSION_METADATA?: { id?: string };
};

const CACHE_STATUS = "x-two-events-cache";
const VERSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VARIANTS = new Set(
  "cookie x-two-island sec-fetch-dest sec-fetch-mode sec-fetch-site purpose sec-purpose x-moz".split(
    " ",
  ),
);

function freshSeconds(response: Response, now = Date.now()): number {
  const raw = response.headers.get(EVENTS_EDGE_EXPIRY);
  if (!raw || !/^\d{13}$/.test(raw)) return 0;
  const remaining = Number(raw) - now;
  return remaining > 0 && remaining <= 60_000 ? Math.floor(remaining / 1000) : 0;
}

function canReuse(response: Response): boolean {
  return (
    response.status === 200 &&
    response.body !== null &&
    !response.headers.has("set-cookie") &&
    /^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "") &&
    response.headers.get("x-two-renderer") === "kit" &&
    !response.headers.has("clear-site-data") &&
    !response.headers.has("content-encoding") &&
    !response.headers.has("content-range") &&
    (response.headers.get("vary") ?? "")
      .split(",")
      .every((name) => VARIANTS.has(name.trim().toLowerCase()))
  );
}

function edgeResponse(response: Response, status?: "HIT" | "MISS", request?: Request): Response {
  const outgoing = new Response(response.body, response);
  const { headers } = outgoing;
  headers.delete(EVENTS_EDGE_EXPIRY);
  if (status) {
    headers.delete("age");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.set("cache-control", "private, no-store");
    headers.set(CACHE_STATUS, status);
  }
  if (request) headers.set("x-request-id", selectRequestId(request.headers.get("cf-ray")));
  return outgoing;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: Pick<ExecutionContext, "waitUntil">,
  ): Promise<Response> {
    const version = env.CF_VERSION_METADATA?.id;
    if (!version || !VERSION_ID.test(version) || !isEventsEdgeRequest(request, env.APP_URL))
      return env.ORIGIN.fetch(request);

    // Both operations use the same header-free key, scoped to this Worker version.
    const key = new Request(`${env.APP_URL}/events?__two_edge=${version}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open("two-events-html");
      const hit = await cache.match(key);
      if (hit && canReuse(hit) && freshSeconds(hit)) return edgeResponse(hit, "HIT", request);
    } catch {
      console.warn("events edge cache read unavailable");
    }

    const fill = new Request(request);
    fill.headers.set(EVENTS_EDGE_FILL, "1");
    const response = await env.ORIGIN.fetch(fill);
    const ttl = freshSeconds(response);
    if (!cache || !ttl || !canReuse(response)) {
      return response.headers.has(EVENTS_EDGE_EXPIRY) ? edgeResponse(response) : response;
    }

    const stored = new Response(response.clone().body, response);
    const { headers } = stored;
    headers.delete("x-request-id");
    headers.delete("cf-placement");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.set("cache-control", `public, max-age=${ttl}, must-revalidate`);
    ctx.waitUntil(
      cache.put(key, stored).catch(() => {
        console.warn("events edge cache write unavailable");
      }),
    );
    return edgeResponse(response, "MISS");
  },
};
