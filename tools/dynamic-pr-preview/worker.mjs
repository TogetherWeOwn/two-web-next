import { WorkerEntrypoint } from "cloudflare:workers";

const ROUTE = /^\/([0-9a-f]{40})(\/.*)?$/;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const HTML_LINKS = [
  ["a[href], link[href]", "href"],
  ["img[src], source[src], video[src], audio[src]", "src"],
  ["video[poster]", "poster"],
];
const POLICY = [
  "sandbox",
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

function lockedResponse(body, { status = 200, type, location } = {}) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": POLICY,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  });
  if (type) headers.set("Content-Type", type);
  if (location) headers.set("Location", location);
  return new Response(body, { status, headers });
}

function errorResponse(message, status) {
  return lockedResponse(message, { status, type: "text/plain; charset=utf-8" });
}

function prefixUrl(value, target, sha) {
  if (!value || value.startsWith("#")) return null;
  try {
    const url = new URL(value, target);
    if (url.protocol === "https:" && url.origin === target.origin) {
      return `/${sha}${url.pathname}${url.search}${url.hash}`;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  return null;
}

async function readAsset(bucket, sha, pathname, head) {
  const index = await bucket.get(`${sha}/assets.json`);
  if (!index || index.size > MAX_INDEX_BYTES) return null;
  const files = await index.json();
  if (!Object.hasOwn(files, pathname)) return null;
  const { offset, length, type } = files[pathname];
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) {
    return null;
  }
  if (head) return lockedResponse(null, { type });
  const asset = await bucket.get(`${sha}/assets.bin`, { range: { offset, length } });
  return asset ? lockedResponse(asset.body, { type }) : null;
}

export class PreviewAssets extends WorkerEntrypoint {
  async fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse("Read-only preview", 405);
    }
    return (
      (await readAsset(
        this.env.BUNDLES,
        this.ctx.props.sha,
        new URL(request.url).pathname,
        request.method === "HEAD",
      )) ?? errorResponse("Asset not found", 404)
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse("Read-only preview", 405);
    }
    const url = new URL(request.url);
    const route = ROUTE.exec(url.pathname);
    if (!route) return errorResponse("Unknown preview", 404);
    const [, sha, path] = route;
    if (!path) return lockedResponse(null, { status: 308, location: `/${sha}/${url.search}` });

    url.pathname = path;
    const head = request.method === "HEAD";
    if (/\.[a-z0-9]+$/i.test(path)) {
      const asset = await readAsset(env.BUNDLES, sha, path, head);
      if (asset) return asset;
    }

    let loaded = false;
    let unavailable = false;
    try {
      const worker = env.LOADER.get(`two-web-next:${sha}`, async () => {
        loaded = true;
        const bundle = await env.BUNDLES.get(`${sha}/bundle.json`);
        if (!bundle || bundle.size > MAX_BUNDLE_BYTES) {
          unavailable = true;
          throw new Error("Missing or oversized preview bundle");
        }
        const encoded = await bundle.json();
        const modules = Object.fromEntries(
          Object.entries(encoded).map(([name, module]) => [
            name,
            typeof module.wasm === "string"
              ? { wasm: Uint8Array.from(atob(module.wasm), (byte) => byte.charCodeAt(0)).buffer }
              : { js: module.js },
          ]),
        );
        return {
          compatibilityDate: "2026-09-29",
          compatibilityFlags: ["nodejs_compat"],
          mainModule: "_worker.js",
          modules,
          globalOutbound: null,
          limits: { cpuMs: 200, subRequests: 20 },
          env: {
            APP_URL: url.origin,
            DEALS_HUB_ENABLED: "true",
            GAME_REVIEWS_ENABLED: "true",
            IGDB_GAMES_ENABLED: "true",
            KIT_ROUTE_EVENTS: "true",
            KIT_ROUTE_HOME: "true",
            KIT_ROUTE_SEO: "true",
            KIT_ROUTE_STATIC: "true",
            ASSETS: ctx.exports.PreviewAssets({ props: { sha } }),
          },
        };
      });
      const applicationRequest = new Request(url, {
        method: request.method,
        redirect: "manual",
        headers: { Accept: request.headers.get("Accept") ?? "*/*" },
      });
      const response = await worker.getEntrypoint().fetch(applicationRequest);
      const location = response.headers.get("Location");
      const namespacedLocation = prefixUrl(location, url, sha);
      if (location && !namespacedLocation)
        return errorResponse("Preview redirect unavailable", 502);
      const type = response.headers.get("Content-Type");
      let output = lockedResponse(head ? null : response.body, {
        status: response.status,
        type,
        location: namespacedLocation,
      });
      output.headers.set("Server-Timing", `bundle;desc="${loaded ? "loaded" : "cached"}"`);
      output.headers.set("X-Preview-Sha", sha);
      if (!head && type?.startsWith("text/html")) {
        const rewriter = new HTMLRewriter();
        for (const [selector, attribute] of HTML_LINKS) {
          rewriter.on(selector, {
            element(element) {
              const next = prefixUrl(element.getAttribute(attribute), url, sha);
              if (next) element.setAttribute(attribute, next);
            },
          });
        }
        output = rewriter.transform(output);
      }
      return output;
    } catch (error) {
      if (unavailable) return errorResponse("Preview bundle unavailable", 404);
      console.error(
        "preview invocation failed",
        sha,
        error instanceof Error ? error.name : "Error",
      );
      return errorResponse("Preview runtime error", 502);
    }
  },
};
