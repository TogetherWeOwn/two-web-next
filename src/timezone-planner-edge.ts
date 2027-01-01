import { durationSince, logHttpRequest, selectRequestId } from "./http/request-log";
import { releaseFields, type VersionMetadata } from "./release-tag";
import {
  defaultPlannerDate,
  PLANNER_FRESH_SECONDS,
  PLANNER_PATH,
  PLANNER_VARY,
} from "./timezone-planner";

const CACHE_CONTROL = `public, max-age=${PLANNER_FRESH_SECONDS}`;
const PRIVATE = `private, max-age=${PLANNER_FRESH_SECONDS}`;
const BYPASS_HEADERS = new Set(
  "authorization cache-control cookie pragma proxy-authorization purpose range sec-gpc sec-purpose x-moz x-two-island".split(
    " ",
  ),
);
const RESPONSE_METADATA = ["age", "cf-cache-status", "date", "expires", "x-request-id"];
const PRIVATE_RESPONSE_HEADERS =
  "cdn-cache-control clear-site-data cloudflare-cdn-cache-control content-encoding content-range location set-cookie".split(
    " ",
  );

export function isCleanPlannerDocument(request: Request, appUrl: string): boolean {
  const { headers, url } = request;
  if (request.method !== "GET" || url !== `${appUrl}${PLANNER_PATH}` || !url.startsWith("https://"))
    return false;
  const mode = headers.get("sec-fetch-mode");
  const dest = headers.get("sec-fetch-dest");
  if ((mode && mode !== "navigate") || (dest && dest !== "document")) return false;
  const accept = headers.get("accept");
  if (accept !== null && accept.trim() !== "*/*" && !/(^|,)\s*text\/html\s*(,|$)/i.test(accept))
    return false;
  for (const [name] of headers) {
    if (BYPASS_HEADERS.has(name) || /^(if-|x-sveltekit-|cf-access-)/.test(name)) return false;
  }
  return true;
}

function shareable(response: Response): boolean {
  const { headers } = response;
  const csp = headers.get("content-security-policy");
  return (
    response.status === 200 &&
    response.body !== null &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    Boolean(csp?.includes("script-src 'self'") && !csp.includes("'nonce-")) &&
    !PRIVATE_RESPONSE_HEADERS.some((name) => headers.has(name))
  );
}

export async function renderPlannerWithEdgeCache(
  request: Request,
  metadata: VersionMetadata,
  waitUntil: (work: Promise<void>) => void,
  render: () => Promise<Response>,
  open: () => Promise<Pick<Cache, "match" | "put">> = () => caches.open("timezone-planner"),
  now = Date.now,
): Promise<Response> {
  const release = releaseFields(metadata);
  const version = release.worker_version_id;
  if (!version) return render();

  const started = performance.now();
  const date = defaultPlannerDate(now());
  const key = new Request(`${request.url}?__two_planner_edge=${version}.${date}`);
  let cache: Pick<Cache, "match" | "put">;
  let hit: Response | undefined;
  try {
    cache = await open();
    hit = await cache.match(key);
  } catch {
    return render();
  }

  const observed = now();
  if (
    hit &&
    shareable(hit) &&
    hit.headers.get("cache-control") === CACHE_CONTROL &&
    defaultPlannerDate(observed) === date
  ) {
    const response = new Response(hit.body, hit);
    for (const name of RESPONSE_METADATA) response.headers.delete(name);
    const requestId = selectRequestId(request.headers.get("cf-ray"));
    response.headers.set("x-request-id", requestId);
    response.headers.set("x-two-planner-cache", "hit");
    const freshThrough = observed + PLANNER_FRESH_SECONDS * 1000;
    response.headers.set(
      "cache-control",
      defaultPlannerDate(freshThrough) === date ? PRIVATE : "private, no-store",
    );
    response.headers.set("vary", PLANNER_VARY);
    logHttpRequest(
      request,
      {
        request_id: requestId,
        route: PLANNER_PATH,
        status: response.status,
        duration_ms: durationSince(started),
        error_class: null,
        ...release,
      },
      { planner_cache: "hit" },
    );
    return response;
  }
  if (hit?.body) waitUntil(hit.body.cancel().catch(() => undefined));

  const response = await render();
  const control = response.headers.get("cache-control");
  if (
    !shareable(response) ||
    ![PRIVATE, "private, no-store"].includes(control ?? "") ||
    response.headers.get("vary") !== PLANNER_VARY ||
    defaultPlannerDate(now()) !== date
  )
    return response;

  const stored = new Response(response.clone().body, response);
  for (const name of [...RESPONSE_METADATA, "vary"]) stored.headers.delete(name);
  stored.headers.set("cache-control", CACHE_CONTROL);
  waitUntil(cache.put(key, stored).catch(() => console.warn("Planner edge cache write failed.")));
  const result = new Response(response.body, response);
  result.headers.set("x-two-planner-cache", "miss");
  return result;
}
