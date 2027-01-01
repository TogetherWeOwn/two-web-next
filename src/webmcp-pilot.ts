import { decodeSinglePath } from "./http/path";

export const WEBMCP_PILOT_SCRIPT = '<script src="/islands/model-context.js" defer></script>';

export function webmcpPilotEnabled(env: { WEBMCP_PILOT_ENABLED?: string }): boolean {
  return env.WEBMCP_PILOT_ENABLED === "true" || env.WEBMCP_PILOT_ENABLED === "1";
}

/**
 * Pilot pages mirror the four read-only tools: `/` (community snapshot),
 * `/events` incl. `/events/past` (event search), `/e/:key` (event detail),
 * `/join` (join handoff). Everything else — admin, auth, APIs, leaves —
 * carries no island.
 */
export function isWebmcpPilotPath(path: string): boolean {
  return (
    path === "/" ||
    path === "/events" ||
    path.startsWith("/events/") ||
    path.startsWith("/e/") ||
    path === "/join"
  );
}

export async function withWebmcpPilot(request: Request, response: Response): Promise<Response> {
  const decoded = decodeSinglePath(new URL(request.url).pathname);
  if (
    request.method !== "GET" ||
    request.headers.has("x-two-island") ||
    response.status !== 200 ||
    !response.headers.get("content-type")?.includes("text/html") ||
    !decoded ||
    decoded.includes("%") ||
    !isWebmcpPilotPath(decoded)
  )
    return response;

  const html = await response.clone().text();
  if (!html.includes("</body>")) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("etag");
  return new Response(html.replace("</body>", `${WEBMCP_PILOT_SCRIPT}</body>`), { headers });
}
