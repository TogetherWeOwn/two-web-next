import { selectRequestId } from "./http/request-log";
import { releaseFields, type VersionMetadata } from "./release-tag";

const CACHE_CONTROL = "public, max-age=300";
const ORIGIN_CONTROL = "public, max-age=3600";
const REQUEST_METADATA = [
  "age",
  "cf-cache-status",
  "date",
  "expires",
  "server-timing",
  "x-request-id",
];
const VARIABLE_HEADERS = [
  "cdn-cache-control",
  "clear-site-data",
  "cloudflare-cdn-cache-control",
  "content-encoding",
  "content-range",
  "location",
  "set-cookie",
];

function isShareable(response: Response): boolean {
  const { headers } = response;
  const csp = headers.get("content-security-policy");
  return (
    response.status === 200 &&
    response.body !== null &&
    headers.get("x-two-renderer") === "kit" &&
    headers.get("x-sveltekit-page") === "true" &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    Boolean(csp?.includes("script-src 'self'") && !csp.includes("'nonce-")) &&
    !VARIABLE_HEADERS.some((name) => headers.has(name))
  );
}

function deliver(request: Request, response: Response, state?: "hit" | "miss"): Response {
  const result = new Response(response.body, response);
  // Only the Cache API holds the shared document. Browsers and downstream
  // intermediaries must consult the active Worker again after a rollback.
  result.headers.set("cache-control", "private, no-store");
  if (state) {
    result.headers.set("x-two-privacy-cache", state);
    result.headers.set("vary", "Cookie");
  }
  if (state === "hit") {
    for (const name of REQUEST_METADATA) result.headers.delete(name);
    result.headers.set("x-request-id", selectRequestId(request.headers.get("cf-ray")));
  }
  return result;
}

export async function renderWithPrivacyCache(
  request: Request,
  metadata: VersionMetadata,
  waitUntil: (work: Promise<void>) => void,
  render: () => Promise<Response>,
  open: () => Promise<Pick<Cache, "match" | "put">> = () => caches.open("privacy-document"),
): Promise<Response> {
  const version = releaseFields(metadata).worker_version_id;
  if (!version) return deliver(request, await render());

  // Version the full document and its headers. Put the version in the path so
  // a zone cache policy that ignores query parameters cannot collapse keys.
  const key = new Request(`${request.url}/.edge/${version}`);
  let cache: Pick<Cache, "match" | "put">;
  let hit: Response | undefined;
  try {
    cache = await open();
    hit = await cache.match(key);
  } catch {
    return deliver(request, await render());
  }
  if (hit && isShareable(hit) && hit.headers.get("cache-control") === CACHE_CONTROL) {
    return deliver(request, hit, "hit");
  }
  if (hit?.body) waitUntil(hit.body.cancel().catch(() => undefined));

  const response = await render();
  if (
    !isShareable(response) ||
    response.headers.get("cache-control") !== ORIGIN_CONTROL ||
    response.headers.get("vary")?.toLowerCase() !== "cookie"
  ) {
    return deliver(request, response);
  }

  const stored = new Response(response.clone().body, response);
  for (const name of [...REQUEST_METADATA, "vary"]) stored.headers.delete(name);
  stored.headers.set("cache-control", CACHE_CONTROL);
  waitUntil(cache.put(key, stored).catch(() => console.warn("Privacy edge cache write failed.")));
  return deliver(request, response, "miss");
}
