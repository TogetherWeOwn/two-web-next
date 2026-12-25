import type { Env } from "../env";
import { storeForEnv } from "../http/session";
import { resolveRequestSession } from "../kit-session";
import { SESSION_COOKIE } from "../session-cookie";
import { requestClientKey } from "../throttle";
import { CLIENT_HEADER, FEED_PATH, VIEWER_HEADER } from "./feed";
import { SOCKET_PATH } from "./page";
import { liveHub, liveViewer } from "./reader";

const refuse = (status: number, headers?: Record<string, string>) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", ...headers } });

/** The two live routes: the bot posts to one, and open pages hold a socket on the other. */
export async function handleLiveRequest(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== FEED_PATH && pathname !== SOCKET_PATH) return null;
  const hub = liveHub(env);
  if (!hub) return refuse(503);
  try {
    if (pathname === FEED_PATH)
      return request.method === "POST" ? await hub.fetch(request) : refuse(405, { Allow: "POST" });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return refuse(426, { Upgrade: "websocket" });
    // Another site could otherwise open a socket with this visitor's cookie.
    if (request.headers.get("Origin") !== new URL(env.APP_URL).origin) return refuse(403);
    const headers = new Headers({
      Upgrade: "websocket",
      [CLIENT_HEADER]: requestClientKey(request.headers),
    });
    if (request.headers.get("Cookie")?.includes(SESSION_COOKIE)) {
      const session = await resolveRequestSession(request, {
        sessionSecret: env.SESSION_SECRET,
        store: await storeForEnv(env),
        roleRecheck: null,
      });
      if (session.status === "unknown") return refuse(503);
      const viewer = liveViewer(session);
      if (viewer) headers.set(VIEWER_HEADER, viewer);
    }
    return await hub.fetch(new Request(request.url, { headers }));
  } catch {
    return refuse(503);
  }
}
