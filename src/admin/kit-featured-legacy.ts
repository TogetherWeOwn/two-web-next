import type { Env } from "../env";
import { decodeRouteParameter, decodeRoutePath } from "../http/path";
import { type ProtectedRead, serveProtectedRequest } from "../http/protected-request";
import { renderSitePage } from "../site-page";
import { eventEditUrl } from "./event-edit-url";
import {
  KIT_ADMIN_FEATURED_LEGACY_ROUTES,
  matchKitFeaturedLegacyEdit,
} from "./kit-featured-legacy-routes";
import { featuredBookmarkTarget } from "./legacy-bookmarks";

const [index, create] = KIT_ADMIN_FEATURED_LEGACY_ROUTES;

function redirect(location: string) {
  return new Response("", {
    status: 301,
    headers: { location, "content-type": "text/plain; charset=UTF-8" },
  });
}

export function adminBookmark(env: Env, path: string, raw: string): ProtectedRead | undefined {
  const featured = path.startsWith(index.path);
  const bookmark = (action: string, render: () => Promise<Response>): ProtectedRead => ({
    access: {
      resource: featured ? "featured_contents" : "events",
      action: "view",
      route: `admin.${featured ? "featured" : "events"}.legacy-${action}`,
    },
    render,
  });
  if (path === index.path) return bookmark("index", async () => redirect("/admin/featured"));
  if (path === create.path) return bookmark("create", async () => redirect("/admin/featured/new"));
  if (path === "/admin/events/create")
    return bookmark("create", async () => redirect("/admin/events/new"));
  if (!/^\/admin\/(?:events|featured-contents)\/[^/]+\/edit$/.test(path)) return;
  const key = decodeRouteParameter(raw.split("/")[3]!);
  if (!featured) return bookmark("edit", async () => redirect(eventEditUrl(key)));
  return bookmark("edit", async () => {
    const target = await featuredBookmarkTarget(env, key);
    if (target === "missing")
      return new Response(
        await renderSitePage({ kind: "admin-error", heading: "Featured content not found" }),
        { status: 404, headers: { "content-type": "text/html; charset=UTF-8" } },
      );
    if (target !== "unavailable") return redirect(target.location);
    return new Response("Admin temporarily unavailable", {
      status: 503,
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
  });
}

export async function fetchKitFeaturedLegacy(request: Request, env: Env, requestId: string) {
  const raw = new URL(request.url).pathname;
  const path = decodeRoutePath(raw);
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    (path !== index.path && path !== create.path && !matchKitFeaturedLegacyEdit(path))
  ) {
    return new Response(null, { status: 404 });
  }
  return serveProtectedRequest(
    request,
    env,
    requestId,
    path,
    "moderator",
    adminBookmark(env, path, raw)!,
  );
}
