import {
  CONTENT_CACHE_CONTROL,
  CONTENT_EDGE_STATUS,
  CONTENT_STORE_CONTROL,
  isCleanContentDocument,
  isContentDocument,
} from "../src/content-edge";
import { selectRequestId } from "../src/http/request-log";

type Env = { APP_URL: string; ORIGIN: Fetcher; CF_VERSION_METADATA?: { id?: string } };

const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const renderHeaders = [
  "age",
  "cf-cache-status",
  "date",
  "expires",
  "server-timing",
  "x-request-id",
];

// Hits and misses leave through the same header normalisation.
function present(response: Response, request: Request, status: "hit" | "miss"): Response {
  const output = new Response(response.body, response);
  for (const name of renderHeaders) output.headers.delete(name);
  output.headers.set("cache-control", CONTENT_CACHE_CONTROL);
  output.headers.set("x-request-id", selectRequestId(request.headers.get("cf-ray")));
  output.headers.set(CONTENT_EDGE_STATUS, status);
  return output;
}

// Default placement keeps this Worker and its Cache API entries beside the
// visitor. Only misses travel to the placed apex Worker.
export default {
  async fetch(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">) {
    const version = env.CF_VERSION_METADATA?.id;
    if (!version || !versionId.test(version) || !isCleanContentDocument(request, env.APP_URL)) {
      return env.ORIGIN.fetch(request);
    }
    // A new edge version retires every old key, including fills still in flight.
    const key = new Request(`${request.url}?__two_edge=${version}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open("two-content-html");
      const hit = await cache.match(key);
      if (hit && isContentDocument(hit, CONTENT_STORE_CONTROL)) return present(hit, request, "hit");
      if (hit?.body) ctx.waitUntil(hit.body.cancel());
    } catch {
      console.warn("FAQ and Rules edge cache read unavailable");
    }
    // The fill drops viewer headers so no viewer-specific variant can be shared.
    const fill = new Request(request.url, {
      headers: { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      // A redirect keeps its Location header and is never stored under this path.
      redirect: "manual",
    });
    const response = await env.ORIGIN.fetch(fill);
    if (!isContentDocument(response)) {
      // Errors pass through. A page that is not shareable is the viewer's own
      // variant, so render it again from their request rather than the fill.
      if (!response.ok) return response;
      if (response.body) ctx.waitUntil(response.body.cancel());
      return env.ORIGIN.fetch(request);
    }
    if (cache) {
      const stored = new Response(response.clone().body, response);
      for (const name of renderHeaders) stored.headers.delete(name);
      stored.headers.set("cache-control", CONTENT_STORE_CONTROL);
      ctx.waitUntil(
        cache
          .put(key, stored)
          .catch(() => console.warn("FAQ and Rules edge cache write unavailable")),
      );
    }
    return present(response, request, "miss");
  },
};
