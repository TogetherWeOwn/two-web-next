import { releaseFields, type VersionMetadata } from "./release-tag";
import { defaultPlannerDate, PLANNER_CACHE, PLANNER_PATH } from "./timezone-planner";

const EDGE_CACHE_CONTROL = "public, max-age=300";
const BYPASS_HEADERS = [
  "authorization",
  "cache-control",
  "cookie",
  "pragma",
  "proxy-authorization",
  "purpose",
  "range",
  "sec-gpc",
  "sec-purpose",
  "x-moz",
  "x-two-island",
];
const UNSHAREABLE_HEADERS = [
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "content-range",
  "location",
  "set-cookie",
  "vary",
  "x-request-id",
];

export interface PlannerEdgeCache {
  open: () => Promise<Pick<Cache, "match" | "put">>;
  waitUntil: (work: Promise<void>) => void;
}

export function plannerEdgeCache(waitUntil: PlannerEdgeCache["waitUntil"]): PlannerEdgeCache {
  return { open: () => caches.open("timezone-planner"), waitUntil };
}

interface PlannerEdgeRequest {
  request: Request;
  appUrl: string;
  metadata: VersionMetadata;
  renderer: "hono" | "kit";
  edge: PlannerEdgeCache;
}

function isCleanDocument(request: Request, appUrl: string): boolean {
  const { headers, url } = request;
  if (request.method !== "GET" || url !== `${appUrl}${PLANNER_PATH}` || !url.startsWith("https://"))
    return false;
  const mode = headers.get("sec-fetch-mode");
  const destination = headers.get("sec-fetch-dest");
  if (
    (mode !== null && mode !== "navigate") ||
    (destination !== null && destination !== "document")
  )
    return false;
  const accept = headers
    .get("accept")
    ?.toLowerCase()
    .split(",")
    .map((value) => value.trim());
  if (accept && !accept.includes("text/html") && !(accept.length === 1 && accept[0] === "*/*"))
    return false;
  if (BYPASS_HEADERS.some((header) => headers.has(header))) return false;
  for (const [name] of headers) {
    if (name.startsWith("if-") || name.startsWith("x-sveltekit-") || name.startsWith("cf-access-"))
      return false;
  }
  return true;
}

function shareableDocument(
  response: Response,
  renderer: PlannerEdgeRequest["renderer"],
  cacheControl: string,
): boolean {
  const { headers, body } = response;
  const kitPage = headers.get("x-sveltekit-page");
  return (
    response.status === 200 &&
    body !== null &&
    !body.locked &&
    !response.bodyUsed &&
    headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() === "text/html" &&
    kitPage === (renderer === "kit" ? "true" : null) &&
    headers.get("cache-control") === cacheControl &&
    !UNSHAREABLE_HEADERS.some((header) => headers.has(header))
  );
}

function mark(response: Response, status: "hit" | "miss" | "bypass"): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", PLANNER_CACHE);
  headers.set("x-two-planner-cache", status);
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Reuse raw HTML before either renderer applies security and the current request ID. */
export async function renderPlannerWithEdgeCache(
  { request, appUrl, metadata, renderer, edge }: PlannerEdgeRequest,
  render: () => Promise<Response>,
  now: () => number = Date.now,
): Promise<Response> {
  const version = releaseFields(metadata).worker_version_id;
  if (!version || !isCleanDocument(request, appUrl)) return mark(await render(), "bypass");

  const date = defaultPlannerDate(now());
  const keyUrl = new URL(request.url);
  keyUrl.searchParams.set("__two_planner_edge", `${renderer}.${version}.${date}`);
  const key = new Request(keyUrl);
  let cache: Awaited<ReturnType<PlannerEdgeCache["open"]>>;
  let cached: Response | undefined;
  try {
    cache = await edge.open();
    cached = await cache.match(key);
  } catch {
    console.warn("Planner edge cache lookup failed.");
    return mark(await render(), "bypass");
  }
  if (cached) {
    if (
      shareableDocument(cached, renderer, EDGE_CACHE_CONTROL) &&
      date === defaultPlannerDate(now())
    )
      return mark(cached, "hit");
    if (cached.body && !cached.body.locked) {
      edge.waitUntil(
        cached.body
          .cancel()
          .catch(() => console.warn("Planner edge cache stream could not close.")),
      );
    }
  }

  const response = await render();
  // Rendering can straddle Saturday night in Central time. Only store a
  // document when the key still names the default date after the render.
  if (!shareableDocument(response, renderer, PLANNER_CACHE) || date !== defaultPlannerDate(now()))
    return mark(response, "bypass");

  const stored = new Response(response.clone().body, response);
  stored.headers.set("cache-control", EDGE_CACHE_CONTROL);
  edge.waitUntil(
    cache.put(key, stored).catch(() => console.warn("Planner edge cache write failed.")),
  );
  return mark(response, "miss");
}
