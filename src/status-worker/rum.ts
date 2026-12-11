const beaconUrl = "https://static.cloudflareinsights.com/beacon.min.js";

export interface StatusRumBindings {
  STATUS_RUM_ENABLED?: string;
  STATUS_RUM_HOSTNAME?: string;
  STATUS_RUM_SITE_TOKEN?: string;
}

/** Apply at the public response boundary, after the status renderer's cache. */
export function withStatusRum(
  request: Request,
  response: Response,
  env: StatusRumBindings,
): Response {
  const token = env.STATUS_RUM_SITE_TOKEN;
  if (
    env.STATUS_RUM_ENABLED !== "true" ||
    !token ||
    !/^[0-9a-f]{32}$/i.test(token) ||
    request.method !== "GET" ||
    response.status !== 200 ||
    response.body === null ||
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/html"
  ) {
    return response;
  }

  // The beacon can report the page path. Admit only the public status homepage.
  const { hostname, pathname, search } = new URL(request.url);
  if (hostname !== env.STATUS_RUM_HOSTNAME || pathname !== "/" || search) return response;

  // Neither variant may be reused by an intermediary or the browser. The
  // renderer can still share its original HTML before this boundary.
  const outgoing = new Response(response.body, response);
  outgoing.headers.set("Cache-Control", "private, no-store, no-transform");
  outgoing.headers.set("CDN-Cache-Control", "no-store");
  outgoing.headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  outgoing.headers.delete("ETag");
  outgoing.headers.delete("Last-Modified");

  const gpc = request.headers.get("Sec-GPC");
  if (gpc?.split(",").some((value) => value.trim() === "1")) {
    return outgoing;
  }

  outgoing.headers.set("Referrer-Policy", "no-referrer");
  for (const header of [
    "Content-Length",
    "Content-Digest",
    "Repr-Digest",
    "Digest",
    "Content-MD5",
  ]) {
    outgoing.headers.delete(header);
  }
  const beacon = `<script defer src="${beaconUrl}" referrerpolicy="no-referrer" data-cf-beacon='${JSON.stringify({ token, spa: false })}'></script>`;
  return new HTMLRewriter()
    .on("body", {
      element(body) {
        body.append(beacon, { html: true });
      },
    })
    .transform(outgoing);
}
