import { ABOUT_EDGE_DOCUMENT, ABOUT_EDGE_FILL, isAboutEdgeRequest } from "../src/about-edge-policy";
import { robotsTagFor } from "../src/http/robots";
import { selectRequestId } from "../src/http/request-log";

type Env = {
  APP_URL: string;
  ORIGIN: Fetcher;
  CF_VERSION_METADATA?: { id?: string };
};

const statusHeader = "x-two-about-cache";
const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Kit uses these fields to distinguish routing and privacy variants. Eligible
// viewers get the same unencoded document from the fixed-header fill.
const knownVary = new Set(
  "accept-encoding cookie x-two-island sec-fetch-dest sec-fetch-mode sec-fetch-site purpose sec-purpose x-moz".split(
    " ",
  ),
);

function isPublicDocument(response: Response, appUrl: string): boolean {
  const { headers } = response;
  const vary = headers.get("vary");
  const csp = headers.get("content-security-policy");
  return (
    response.status === 200 &&
    response.body !== null &&
    headers.get(ABOUT_EDGE_DOCUMENT) === "1" &&
    headers.get("x-two-renderer") === "kit" &&
    headers.get("x-sveltekit-page") === "true" &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    Boolean(csp && !csp.includes("'nonce-")) &&
    headers.get("x-robots-tag") === robotsTagFor(appUrl, new URL(appUrl).hostname) &&
    !["set-cookie", "clear-site-data", "content-encoding", "content-range", "location"].some(
      (name) => headers.has(name),
    ) &&
    (vary === null || vary.split(",").every((name) => knownVary.has(name.trim().toLowerCase())))
  );
}

function outgoing(response: Response, request: Request, status?: "HIT" | "MISS"): Response {
  if (!status && !response.headers.has(ABOUT_EDGE_DOCUMENT)) return response;
  const result = new Response(response.body, response);
  const { headers } = result;
  headers.delete(ABOUT_EDGE_DOCUMENT);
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
    if (!version || !versionId.test(version) || !isAboutEdgeRequest(request, env.APP_URL)) {
      return outgoing(await env.ORIGIN.fetch(request), request);
    }

    // A new edge version retires every old key, including fills still in flight.
    const key = new Request(`${env.APP_URL}/about?__two_edge=${version}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open("two-about-html");
      const hit = await cache.match(key);
      if (hit && isPublicDocument(hit, env.APP_URL)) return outgoing(hit, request, "HIT");
      if (hit?.body) ctx.waitUntil(hit.body.cancel());
    } catch {
      console.warn("About edge cache read unavailable");
    }

    // The fill excludes viewer headers so a new origin variant cannot inherit one.
    const fill = new Request(request.url, {
      headers: { accept: "text/html", [ABOUT_EDGE_FILL]: "1" },
    });
    const response = await env.ORIGIN.fetch(fill);
    if (!cache || !isPublicDocument(response, env.APP_URL)) return outgoing(response, request);
    const stored = new Response(response.clone().body, response);
    stored.headers.delete("x-request-id");
    stored.headers.set("cache-control", "public, max-age=60, must-revalidate");
    ctx.waitUntil(
      cache.put(key, stored).catch(() => console.warn("About edge cache write unavailable")),
    );
    return outgoing(response, request, "MISS");
  },
};
