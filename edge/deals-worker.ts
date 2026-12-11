import {
  DEALS_EDGE_DOCUMENT,
  DEALS_EDGE_FILL,
  DEALS_EDGE_MAX_TTL_SECONDS,
  isDealsEdgeRequest,
} from "../src/deals-edge-policy";
import { robotsTagFor } from "../src/http/robots";
import { selectRequestId } from "../src/http/request-log";

type Env = {
  APP_URL: string;
  ORIGIN: Fetcher;
  CF_VERSION_METADATA?: { id?: string };
};

const statusHeader = "x-two-deals-cache";
const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Same representation variants as the About edge: eligible viewers all get the
// same unencoded document from the fixed-header fill.
const knownVary = new Set(
  "accept-encoding cookie x-two-island sec-fetch-dest sec-fetch-mode sec-fetch-site purpose sec-purpose x-moz".split(
    " ",
  ),
);

/** The edge TTL the origin granted this document, or 0 when it is not storable. */
function documentTtl(response: Response, appUrl: string): number {
  const { headers } = response;
  const vary = headers.get("vary");
  const csp = headers.get("content-security-policy");
  const granted = headers.get(DEALS_EDGE_DOCUMENT) ?? "";
  const storable =
    response.status === 200 &&
    response.body !== null &&
    /^[1-9][0-9]?$/.test(granted) &&
    headers.get("x-two-renderer") === "kit" &&
    headers.get("x-sveltekit-page") === "true" &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    Boolean(csp && !csp.includes("'nonce-")) &&
    headers.get("x-robots-tag") === robotsTagFor(appUrl, new URL(appUrl).hostname) &&
    !["set-cookie", "clear-site-data", "content-encoding", "content-range", "location"].some(
      (name) => headers.has(name),
    ) &&
    (vary === null || vary.split(",").every((name) => knownVary.has(name.trim().toLowerCase())));
  return storable ? Math.min(Number(granted), DEALS_EDGE_MAX_TTL_SECONDS) : 0;
}

function outgoing(response: Response, request: Request, status?: "HIT" | "MISS"): Response {
  if (!status && !response.headers.has(DEALS_EDGE_DOCUMENT)) return response;
  const result = new Response(response.body, response);
  const { headers } = result;
  headers.delete(DEALS_EDGE_DOCUMENT);
  if (status) {
    headers.delete("age");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.set("cache-control", "private, no-store");
    headers.set(statusHeader, status);
    headers.set("x-request-id", selectRequestId(request.headers.get("cf-ray")));
  }
  return result;
}

export default {
  async fetch(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">) {
    const version = env.CF_VERSION_METADATA?.id;
    if (!version || !versionId.test(version) || !isDealsEdgeRequest(request, env.APP_URL)) {
      return outgoing(await env.ORIGIN.fetch(request), request);
    }

    // A new edge version retires every old key, including fills still in flight.
    const keyUrl = new URL(request.url);
    keyUrl.searchParams.set("__two_edge", version);
    const key = new Request(keyUrl);
    let cache: Cache | undefined;
    try {
      cache = await caches.open("two-deals-html");
      const hit = await cache.match(key);
      if (hit && documentTtl(hit, env.APP_URL)) return outgoing(hit, request, "HIT");
      if (hit?.body) ctx.waitUntil(hit.body.cancel());
    } catch {
      console.warn("Deals edge cache read unavailable");
    }

    // The fill excludes viewer headers so a new origin variant cannot inherit one.
    const fill = new Request(request.url, {
      headers: { accept: "text/html", [DEALS_EDGE_FILL]: "1" },
    });
    const response = await env.ORIGIN.fetch(fill);
    const ttl = cache ? documentTtl(response, env.APP_URL) : 0;
    if (!cache || !ttl) return outgoing(response, request);
    const stored = new Response(response.clone().body, response);
    stored.headers.delete("x-request-id");
    stored.headers.set("cache-control", `public, max-age=${ttl}, must-revalidate`);
    ctx.waitUntil(
      cache.put(key, stored).catch(() => console.warn("Deals edge cache write unavailable")),
    );
    return outgoing(response, request, "MISS");
  },
};
