import { type StatusRumBindings, withStatusRum } from "../../src/status-worker/rum";

const html =
  "<!doctype html><html><head><title>TWO Network Status Page</title></head><body><main>All systems operational</main></body></html>";

function renderStatus(request: Request): Response {
  switch (request.headers.get("X-Fixture-Response")) {
    case "json":
      return Response.json({ ok: true });
    case "redirect":
      return Response.redirect(new URL("/", request.url).href, 302);
    case "error":
      return new Response(html, { status: 500, headers: { "Content-Type": "text/html" } });
    default:
      return new Response(request.method === "HEAD" ? null : html, {
        headers: {
          "Content-Type": "TeXt/HtMl; charset=UTF-8",
          "Cache-Control": "public, max-age=60",
          "CDN-Cache-Control": "public, max-age=60",
          "Cloudflare-CDN-Cache-Control": "public, max-age=60",
          "Content-Security-Policy":
            "default-src 'self'; script-src https://static.cloudflareinsights.com/beacon.min.js; connect-src https://cloudflareinsights.com",
          ETag: '"status-html"',
          "Last-Modified": "Fri, 04 Dec 2026 12:00:00 GMT",
        },
      });
  }
}

export default {
  async fetch(request: Request, env: StatusRumBindings): Promise<Response> {
    if (request.method !== "GET") return withStatusRum(request, renderStatus(request), env);

    // Both layers use the URL alone. A downstream cache hit skips the Worker,
    // so the test gives that cache the first chance to serve every request.
    const key = new Request(request.url);
    const sharedCache = await caches.open("public-response");
    const reused = await sharedCache.match(key);
    if (reused) return reused;

    const rendererCache = await caches.open("status-renderer");
    const cached = await rendererCache.match(key);
    const original = cached ?? renderStatus(request);
    if (!cached && original.status === 200) await rendererCache.put(key, original.clone());

    const outgoing = withStatusRum(request, original, env);
    const response = new Response(outgoing.body, outgoing);
    response.headers.set("X-Fixture-Renderer", cached ? "HIT" : "MISS");
    if (response.status === 200) {
      await sharedCache.put(key, response.clone());
      response.headers.set("X-Fixture-Shared-Stored", String(!!(await sharedCache.match(key))));
    }
    return response;
  },
};
