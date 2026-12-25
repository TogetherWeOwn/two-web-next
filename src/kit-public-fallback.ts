import { operatorFallback } from "./admin/kit-operator-fallback";
import {
  AFFILIATE_PATCH_PATH,
  affiliateIndex,
  affiliatePatchPath,
  fetchKitAffiliatePrograms,
} from "./admin/kit-affiliate-programs";
import { fetchKitEventForm } from "./admin/event-form";
import { fetchKitFeaturedAction } from "./admin/featured-actions";
import { adminBookmark } from "./admin/kit-featured-legacy";
import { adminWritePath, kitFeaturedAction } from "./admin/kit-serving";
import { fetchKitAlertProbe, KIT_ALERT_PROBE_ROUTE } from "./alert-probe";
import { fetchKitQaLogin } from "./auth/qa-login";
import { writeKitProfileEndpoint } from "./profiles/kit-write";
import { KIT_PROFILE_WRITE_PATH, profileWritePath } from "./profiles/kit-write-route";
import { serveModeratorWrite, serveProtectedRequest } from "./http/protected-request";
import { memberReadActive, refuseMemberRead } from "./member-reads";
import { EVENTS_MARKDOWN_PATH } from "./ai-friendly/kit-event-markdown-routes";
import {
  opsCrossOriginResponse,
  renderNotFoundDocument,
  unhandledEndpointError,
} from "./error-responses";
import { isSameOriginAllowed } from "./http/same-origin";
import type { Env } from "./env";
import { fetchKitEventDetailJson } from "./events/kit-detail-json-fetch";
import { KIT_EVENT_COLLECTION_ROUTE, KIT_EVENT_JSON_ROUTE } from "./events/kit-json-routes";
import { KIT_STATIC_FEED_PATHS } from "./events/kit-static-feed-routes";
import { fetchEventRead } from "./events/read-request";
import { brandedNotFoundFallback } from "./http/not-found";
import { decodeRouteParameter, decodeRoutePath } from "./http/path";
import { fetchKitCspReports, KIT_CSP_REPORTS_ROUTE } from "./kit-csp-reports-fetch";
import { KIT_SECURITY_TXT_ROUTE } from "./kit-security-txt-route";
import { KIT_SEO_ROUTES } from "./kit-seo-routes";
import { withPinnedAssetCache } from "./pinned-assets";
import { fetchKitStagingVoiceProbe, KIT_STAGING_VOICE_ROUTES } from "./probes/staging-voice-move";
import { KIT_PUBLIC_API_ROUTES, PUBLIC_API_PATHS } from "./public-data/kit-routes";
import { publicApiHandlers } from "./public-data/routes";
import { isPublicApiPath, publicApiNotFound } from "./public-data/unknown-path";
import { KIT_STATIC_TEXT_ROUTES } from "./static-public";
import { KIT_UP_ROUTE } from "./up-response";
import { KIT_VERSION_ROUTE } from "./version";

export const PUBLIC_READ_PATHS: ReadonlySet<string> = new Set([
  ...KIT_STATIC_TEXT_ROUTES.map(({ path }) => path),
  EVENTS_MARKDOWN_PATH,
  ...Object.values(KIT_STATIC_FEED_PATHS),
  KIT_EVENT_COLLECTION_ROUTE.path,
  ...KIT_PUBLIC_API_ROUTES.filter((route) => !("dynamic" in route)).map(({ path }) => path),
  ...KIT_SEO_ROUTES.map(({ path }) => path),
  KIT_SECURITY_TXT_ROUTE.path,
  KIT_UP_ROUTE.path,
  KIT_VERSION_ROUTE.path,
]);

// These mounts can still authenticate, redirect, audit or perform a write
// even when Kit found no endpoint. Never replace their decision with a 404.
function needsLegacyHandler(method: string, path: string, env: Env): boolean {
  const authRollback = (env.KIT_ROUTE_AUTH ?? "true") !== "true";
  if (method === "GET" || method === "HEAD") {
    return (
      (authRollback &&
        (path.startsWith("/auth/") || path === "/join/discord" || path === "/join/callback")) ||
      // Registered reads left over after Kit selection include explicit rollback.
      PUBLIC_READ_PATHS.has(path) ||
      /^\/events\/.+\.ics$/.test(path) ||
      /^\/e\/.+\.md$/.test(path)
    );
  }
  if (path === "/mcp" && (method === "POST" || method === "OPTIONS"))
    return (env.KIT_ROUTE_MCP ?? "true") !== "true";
  return (
    method === "POST" &&
    ((path === "/api/agent-events" && (env.KIT_ROUTE_AGENT_EVENTS ?? "true") !== "true") ||
      (authRollback &&
        (path.startsWith("/auth/qa/") || path === "/logout" || path === "/logout/everywhere")))
  );
}

function formWritePath(method: string, path: string) {
  if (method !== "POST" && method !== "PATCH") return;
  if (profileWritePath.test(path)) return KIT_PROFILE_WRITE_PATH;
  if (method === "POST") return adminWritePath(path);
  if (affiliatePatchPath(path)) return AFFILIATE_PATCH_PATH;
}

// The host check allows a different port, while the core ops family requires
// the exact origin. Keep the same admission checks and response on those URLs.
function probeOrReport(request: Request, env: Env, path: string, id: string) {
  if (request.method !== "POST") return;
  if (path === KIT_ALERT_PROBE_ROUTE.path) return () => fetchKitAlertProbe(request, env, id);
  if (KIT_STAGING_VOICE_ROUTES.some((route) => route.path === path))
    return () => fetchKitStagingVoiceProbe(request, env, id);
  if (path === KIT_CSP_REPORTS_ROUTE.path) return () => fetchKitCspReports(request, env);
}

async function publicMiss(
  request: Request,
  env: Env,
  path: string,
  id: string,
  write: string | undefined,
  respond: (() => Promise<Response> | null) | undefined,
  notFoundPage: (path: string) => Promise<string>,
): Promise<Response> {
  if (
    !isSameOriginAllowed({
      method: request.method,
      path,
      requestUrl: request.url,
      appUrl: env.APP_URL,
      origin: request.headers.get("origin") ?? undefined,
      fetchSite: request.headers.get("sec-fetch-site") ?? undefined,
    })
  )
    return opsCrossOriginResponse(request, id);
  const response = respond?.();
  if (response) return response;
  if (write === KIT_PROFILE_WRITE_PATH)
    return writeKitProfileEndpoint(request, env, id, "fallback");
  if (write === AFFILIATE_PATCH_PATH) return fetchKitAffiliatePrograms(request, env, id);
  if (write) {
    const submit = kitFeaturedAction(write) ? fetchKitFeaturedAction : fetchKitEventForm;
    return serveModeratorWrite(request, env, id, path, (actor) => submit(request, env, actor, id));
  }
  if (isPublicApiPath(path)) {
    const response = publicApiNotFound(id);
    return request.method === "HEAD" ? new Response(null, response) : response;
  }
  const raw = new URL(request.url).pathname;
  if (request.method === "POST" && /^\/auth\/qa\/[^/]+$/.test(path))
    return fetchKitQaLogin(
      request,
      env,
      decodeRouteParameter(raw.slice(raw.lastIndexOf("/") + 1)),
      id,
    );

  const read = request.method === "GET" || request.method === "HEAD";
  const miss = async () => {
    if (env.ASSETS && read) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) {
        // A static file is not a classified member response.
        if (memberReadActive()) refuseMemberRead();
        return withPinnedAssetCache(request.url, new Response(asset.body, asset));
      }
    }
    return brandedNotFoundFallback(request, () => notFoundPage(path));
  };
  if (/^\/admin(?:\/|$)/.test(path)) {
    const target =
      read &&
      (path === "/admin/affiliate-programs" ? affiliateIndex(env) : adminBookmark(env, path, raw));
    return serveProtectedRequest(
      request,
      env,
      id,
      path,
      "moderator",
      target || {
        access: { resource: "not-found", action: "view", route: "admin.not-found" },
        render: miss,
      },
    );
  }
  if (read && (path === "/members" || path === "/members/")) return miss();
  if (path === "/profile" || path === "/leaderboards/members" || /^\/members(?:\/|$)/.test(path)) {
    return serveProtectedRequest(request, env, id, path, "member", {
      access: {
        resource: "profile",
        action: "view",
        route: path === "/profile" ? "profile" : "profiles.show",
      },
      render: miss,
    });
  }
  return miss();
}

export async function fetchPublicFallback(
  request: Request,
  env: Env,
  id: string,
  trusted: boolean,
  notFoundPage: (path: string) => Promise<string>,
): Promise<{ path: string; response: Response } | undefined> {
  if (!trusted) {
    console.warn(
      JSON.stringify({
        event: "http.untrusted_host",
        request_id: id,
        next_action: "check_app_url_and_proxy_host",
      }),
    );
    return {
      path: "unmatched",
      response: await brandedNotFoundFallback(request, () => renderNotFoundDocument()),
    };
  }
  // Kit may strip a literal __data.json key or have no route ID after a
  // decoding failure. Classify the original path before reading a parameter.
  const raw = new URL(request.url).pathname;
  const path = decodeRoutePath(raw);
  if (needsLegacyHandler(request.method, path, env)) return;
  const operator = operatorFallback(request, env, path, id);
  if ((operator?.flag ?? "true") !== "true") return;
  const respond = operator?.respond ?? probeOrReport(request, env, path, id);
  const write = formWritePath(request.method, path);
  if (write === KIT_PROFILE_WRITE_PATH && (env.KIT_ROUTE_PROFILE_WRITES ?? "true") !== "true")
    return;
  const read = request.method === "GET" || request.method === "HEAD";
  const detail = read && /^\/(api\/public\/)?events\/[^/]+$/.exec(path);
  const route = detail
    ? detail[1]
      ? PUBLIC_API_PATHS.event
      : KIT_EVENT_JSON_ROUTE.path
    : (operator?.path ?? write ?? (respond ? path : "unmatched"));
  try {
    if (!detail)
      return {
        path: route,
        response: await publicMiss(request, env, path, id, write, respond, notFoundPage),
      };
    // Decode the original segment once. A stray percent followed by
    // escaped digits must never combine into a second, valid escape.
    const key = decodeRouteParameter(raw.slice(raw.lastIndexOf("/") + 1));
    if (route === PUBLIC_API_PATHS.event) {
      if ((env.KIT_ROUTE_PUBLIC_API ?? "true") !== "true") return;
      const response = await fetchEventRead(request, env, route, id, (input) =>
        publicApiHandlers.event(input, () => key),
      );
      return { path: route, response };
    }
    if ((env.KIT_ROUTE_EVENT_JSON ?? "true") !== "true") return;
    const response = await fetchKitEventDetailJson(request, env, key, id);
    if (response) return { path: route, response };
  } catch (error) {
    return { path: route, response: await unhandledEndpointError(error, request, route, id) };
  }
}
