import { type Context } from "./http/context";
import { adminWayBack } from "./admin-wayback";
import { alertRequestError } from "./alerts";
import { isDatabaseUnavailable } from "./db/errors";
import type { SuggestedEvent } from "./events/suggestions";
import { negotiateErrorAccept } from "./http/accepts";
import { decodeRoutePath } from "./http/path";
import { BRANDED_NOT_FOUND } from "./http/not-found";
import {
  bufferedMemberHtml,
  bufferedMemberJson,
  bufferedMemberText,
  memberReadActive,
} from "./member-reads";
import { jsonRefusal, refusalBody } from "./json-refusal";
import { cachedNotFoundSuggestions } from "./not-found-suggestions";
import { acceptsJson } from "./media-type";
import { safeRequestId } from "./request-log";
import { renderSitePage, type SiteErrorPage } from "./site-page";

function supportReference(c: Context): string | undefined {
  return safeRequestId(c.get("requestId"));
}

function errorDocument(page: Omit<SiteErrorPage, "kind">): Promise<string> {
  return renderSitePage({ kind: "error", ...page });
}

export function renderNotFoundDocument(suggestions: SuggestedEvent[] = []): Promise<string> {
  return errorDocument({ code: 404, suggestions });
}

export async function notFoundResponse(
  c: Context,
  suggestions: SuggestedEvent[] = [],
): Promise<Response> {
  const { status, headers } = BRANDED_NOT_FOUND;
  if (memberReadActive()) {
    if (c.get("adminActor"))
      c.set("access", { resource: "not-found", action: "view", route: "admin.not-found" });
    return bufferedMemberHtml(c, renderNotFoundDocument(suggestions), status);
  }
  c.header("cache-control", headers["cache-control"]);
  c.status(status);
  return c.html(await renderNotFoundDocument(suggestions), undefined, {
    "Content-Type": headers["content-type"],
  });
}

export async function notFoundHandler(c: Context): Promise<Response> {
  return notFoundResponse(c, await cachedNotFoundSuggestions(c.env, c.req.path));
}

export function internalErrorHandler(
  err: unknown,
  c: Context,
  routeLabel = "unmatched",
): Response | Promise<Response> {
  alertRequestError(err, {
    method: c.req.method,
    route: routeLabel,
    requestId: c.get("requestId"),
  });
  if (memberReadActive()) {
    console.error("Member request failed; refusing contents.", {
      exception: err instanceof Error ? err.constructor.name : "unknown",
      request_id: safeRequestId(c.get("requestId")),
    });
    return bufferedMemberText(c, "Member data is temporarily unavailable.", 503);
  }
  if (isDatabaseUnavailable(err)) return databaseUnavailable(c);
  c.header("cache-control", "no-store, private");
  c.status(500);
  return c.html(errorDocument({ code: 500, supportReference: supportReference(c) }));
}

export async function unhandledEndpointError(
  err: unknown,
  request: Request,
  route: string,
  requestId: string | undefined,
  headers = new Headers(),
): Promise<Response> {
  alertRequestError(err, { method: request.method, route, requestId });
  return endpointFailure(request, requestId, headers, isDatabaseUnavailable(err));
}

export async function endpointFailure(
  request: Request,
  requestId: string | undefined,
  headers: Headers,
  outage: boolean,
): Promise<Response> {
  headers.set("cache-control", "no-store, private");
  const supportReference = safeRequestId(requestId);
  if (outage) {
    headers.set("retry-after", String(OUTAGE_RETRY_AFTER_SECONDS));
    varyAccept({ res: { headers }, header: (name, value) => headers.set(name, value) });
    if (
      decodeRoutePath(new URL(request.url).pathname) === "/events.json" ||
      negotiateErrorAccept(request.headers.get("Accept")).type === "application/json"
    )
      return Response.json(outageJsonBody(supportReference), { status: 503, headers });
  }
  const status = outage ? 503 : 500;
  headers.set("content-type", "text/html; charset=UTF-8");
  return new Response(await errorDocument({ code: status, supportReference }), { status, headers });
}

export async function opsCrossOriginResponse(
  request: Request,
  requestId?: string,
): Promise<Response> {
  const headers = { "cache-control": "no-store, private", vary: "Accept" };
  const { pathname } = new URL(request.url);
  if (
    !prefersHtmlRefusal(request.method, decodeRoutePath(pathname), request.headers.get("Accept"))
  ) {
    return Response.json(refusalBody("cross_origin", requestId), { status: 403, headers });
  }
  const page = await errorDocument({ code: 403, supportReference: safeRequestId(requestId) });
  return new Response(page, {
    status: 403,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" },
  });
}

export function varyAccept(c: {
  res: { headers: Headers };
  header(name: string, value: string): void;
}) {
  const current = c.res.headers.get("Vary");
  if (current) {
    const dims = current.split(",").map((d) => d.trim().toLowerCase());
    if (!dims.includes("accept")) {
      c.header("Vary", `${current}, Accept`);
    }
  } else {
    c.header("Vary", "Accept");
  }
}

export function rateLimitExceeded(c: Context, retryAfter = 60): Response | Promise<Response> {
  const n = clampOutageRetryAfter(retryAfter);
  c.header("Retry-After", String(n));
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(429);
  if (isFeedErrorPath(c.req.path)) {
    return c.text("Too many requests", 429);
  }
  if (jsonOnlyEventRequest(c) || outageRepresentation(c) === "application/json") {
    return c.json(rateLimitJsonBody(n, supportReference(c)));
  }
  return c.html(
    errorDocument({
      code: 429,
      supportReference: supportReference(c),
      adminBack: adminWayBack(c.req.path) ?? undefined,
    }),
  );
}

function rateLimitJsonBody(retryAfter: number, requestId: string | undefined) {
  return {
    code: "rate_limited",
    reason: "rate_limited",
    message: `Too many requests. Try again in ${retryAfter} seconds.`,
    retry_after: retryAfter,
    next: "Wait for Retry-After, then retry.",
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}

export async function publicRateLimitResponse(
  request: Request,
  requestId: unknown,
  retryAfter: number,
  format?: "feed",
): Promise<Response> {
  const n = clampOutageRetryAfter(retryAfter);
  const headers = new Headers({
    "cache-control": "no-store, private",
    "retry-after": String(n),
    vary: "Accept",
  });
  const reference = safeRequestId(requestId);
  const path = decodeRoutePath(new URL(request.url).pathname);
  if (format === "feed" || isFeedErrorPath(path)) {
    headers.set("content-type", "text/plain; charset=UTF-8");
    return new Response("Too many requests", { status: 429, headers });
  }
  if (
    path === "/events.json" ||
    negotiateErrorAccept(request.headers.get("Accept")).type === "application/json"
  ) {
    return Response.json(rateLimitJsonBody(n, reference), { status: 429, headers });
  }
  headers.set("content-type", "text/html; charset=UTF-8");
  return new Response(await errorDocument({ code: 429, supportReference: reference }), {
    status: 429,
    headers,
  });
}

function jsonOnlyEventRequest(c: Context): boolean {
  return jsonOnlyEventPath(c.req.method, c.req.path);
}

function jsonOnlyEventPath(rawMethod: string, path: string): boolean {
  const method = rawMethod.toUpperCase();
  if (method === "GET" || method === "HEAD") return path === "/events.json";
  if (method === "POST") {
    return (
      path === "/events" ||
      /^\/events\/[^/]+\/(publish|cancel|duplicate|rsvp-pause|rsvp-reopen)$/.test(path)
    );
  }
  if (method === "PATCH") return /^\/events\/[^/]+$/.test(path);
  if (method === "PUT" || method === "DELETE") return /^\/events\/[^/]+\/rsvp$/.test(path);
  return false;
}

export function outageRepresentation(c: Context): string {
  return negotiateErrorAccept(c.req.header("Accept")).type;
}

export function prefersHtmlError(c: Context): boolean {
  return prefersHtmlRefusal(c.req.method, c.req.path, c.req.header("Accept"));
}

function prefersHtmlRefusal(method: string, path: string, accept: string | undefined | null) {
  if (jsonOnlyEventPath(method, path) || path.startsWith("/api/") || isFeedErrorPath(path)) {
    return false;
  }
  return negotiateErrorAccept(accept).prefersHtml;
}

const BAD_REQUEST_MESSAGE = "Check your request and try again.";
const PAYLOAD_TOO_LARGE_MESSAGE = "Reduce the size of your request and try again.";

const badRequestBody = { error: "bad_request", message: BAD_REQUEST_MESSAGE };

function payloadTooLargeBody(requestId: string | undefined) {
  return {
    reason: "payload_too_large",
    message: PAYLOAD_TOO_LARGE_MESSAGE,
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}

export function apiUploadRefusal(status: 400 | 413, requestId?: string): Response {
  return Response.json(
    status === 413 ? payloadTooLargeBody(safeRequestId(requestId)) : badRequestBody,
    { status, headers: { "cache-control": "no-store, private", vary: "Accept" } },
  );
}

export async function probeUploadRefusal(
  request: Request,
  status: 400 | 413,
  requestId?: string,
): Promise<Response> {
  if (negotiateErrorAccept(request.headers.get("Accept")).type === "application/json")
    return apiUploadRefusal(status, requestId);
  const page = await errorDocument(
    status === 413
      ? {
          code: 413,
          returnTo: payloadTooLargeReturn(decodeRoutePath(new URL(request.url).pathname)),
          supportReference: safeRequestId(requestId),
        }
      : { code: 400 },
  );
  return new Response(page, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "text/html; charset=UTF-8",
      vary: "Accept",
    },
  });
}

// JSON-RPC "Invalid Request": the one static transport code for early /mcp
// refusals (over-cap 413, broken-stream 400, over-budget 429), matching the
// documented batch refusal in mcp/routes.ts. Transport failures happen before
// any id is known, so the id is always null; data carries the machine
// vocabulary's next action plus the request id for correlation.
function isMcpTransport(c: Context): boolean {
  return c.req.method.toUpperCase() === "POST" && c.req.path === "/mcp";
}

export function mcpTransportErrorBody(
  message: string,
  next: string,
  requestId: string | undefined,
) {
  return {
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32600,
      message,
      data: { next, request_id: requestId },
    },
  };
}

export function mcpUploadErrorBody(status: 400 | 413, requestId: string | undefined) {
  return status === 413
    ? mcpTransportErrorBody(
        PAYLOAD_TOO_LARGE_MESSAGE,
        "Reduce the request size and retry.",
        requestId,
      )
    : mcpTransportErrorBody(BAD_REQUEST_MESSAGE, "Fix the request and retry.", requestId);
}

export function badRequest(c: Context): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(400);
  if (isMcpTransport(c)) return c.json(mcpUploadErrorBody(400, c.get("requestId")));
  if (isFeedErrorPath(c.req.path)) {
    return memberReadActive()
      ? bufferedMemberText(c, "Bad request", 400)
      : c.text("Bad request", 400);
  }
  if (
    jsonOnlyEventRequest(c) ||
    c.req.path.startsWith("/api/") ||
    outageRepresentation(c) === "application/json"
  ) {
    return memberReadActive() ? bufferedMemberJson(c, badRequestBody, 400) : c.json(badRequestBody);
  }
  const page = errorDocument({ code: 400 });
  return memberReadActive() ? bufferedMemberHtml(c, page, 400) : c.html(page);
}

export const OUTAGE_RETRY_AFTER_SECONDS = 60;

export function clampOutageRetryAfter(retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS): number {
  const parsed = Math.floor(retryAfter);
  return Number.isFinite(parsed) ? Math.max(1, parsed) : OUTAGE_RETRY_AFTER_SECONDS;
}

export function databaseUnavailable(
  c: Context,
  jsonOnly = false,
  retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS,
): Response | Promise<Response> {
  c.header("Retry-After", String(clampOutageRetryAfter(retryAfter)));
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(503);
  if (jsonOnly || jsonOnlyEventRequest(c) || outageRepresentation(c) === "application/json") {
    return c.json(outageJsonBody(supportReference(c)));
  }
  return c.html(errorDocument({ code: 503, supportReference: supportReference(c) }));
}

function outageJsonBody(requestId: string | undefined) {
  return {
    error: "db_unavailable",
    message: "The service is temporarily unavailable. Try again shortly.",
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}

export function databaseUnavailableBuffered(
  c: Context,
  retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS,
): Response | Promise<Response> {
  c.header("Retry-After", String(clampOutageRetryAfter(retryAfter)));
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(503);
  if (jsonOnlyEventRequest(c) || outageRepresentation(c) === "application/json") {
    return bufferedMemberJson(c, outageJsonBody(supportReference(c)), 503);
  }
  return bufferedMemberHtml(
    c,
    errorDocument({ code: 503, supportReference: supportReference(c) }),
    503,
  );
}

function payloadTooLargeReturn(path: string): { href: string; label: string } {
  if (/^\/members\/[^/]+$/.test(path)) {
    return { href: path, label: "Back to your profile" };
  }
  const rsvp = /^\/e\/([^/]+)\/rsvp$/.exec(path);
  if (rsvp) {
    return { href: `/e/${rsvp[1]}`, label: "Back to the event" };
  }
  return { href: "/", label: "Continue to the homepage" };
}

export function payloadTooLarge(c: Context): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(413);
  if (isMcpTransport(c)) return c.json(mcpUploadErrorBody(413, c.get("requestId")));
  if (
    jsonOnlyEventRequest(c) ||
    c.req.path.startsWith("/api/") ||
    outageRepresentation(c) === "application/json"
  ) {
    return c.json(payloadTooLargeBody(supportReference(c)));
  }
  return c.html(
    errorDocument({
      code: 413,
      returnTo: payloadTooLargeReturn(c.req.path),
      supportReference: supportReference(c),
    }),
  );
}

export function isFeedErrorPath(path: string): boolean {
  return /\.rss$|\.ics$|\.md$|^\/llms\.txt$/.test(path);
}

function forbiddenJsonBody(requestId: string | undefined) {
  return {
    error: "forbidden",
    message: "You do not have access to this.",
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}

export async function forbiddenPageResponse(
  request: Request,
  requestId?: string,
): Promise<Response> {
  const headers = { "cache-control": "no-store, private", vary: "Accept" };
  const supportReference = safeRequestId(requestId);
  if (negotiateErrorAccept(request.headers.get("accept")).type === "application/json")
    return Response.json(forbiddenJsonBody(supportReference), { status: 403, headers });
  return new Response(await errorDocument({ code: 403, supportReference }), {
    status: 403,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" },
  });
}

export function forbidden(c: Context): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(403);
  if (isFeedErrorPath(c.req.path)) {
    return memberReadActive() ? bufferedMemberText(c, "Forbidden", 403) : c.text("Forbidden", 403);
  }
  if (
    jsonOnlyEventRequest(c) ||
    c.req.path.startsWith("/api/") ||
    outageRepresentation(c) === "application/json"
  ) {
    const body = forbiddenJsonBody(supportReference(c));
    return memberReadActive() ? bufferedMemberJson(c, body, 403) : c.json(body);
  }
  const page = errorDocument({ code: 403, supportReference: supportReference(c) });
  return memberReadActive() ? bufferedMemberHtml(c, page, 403) : c.html(page);
}

/** Kit's error page is always HTML and has no retry time. A refused page read needs both. */
export async function negotiatedPageRefusal(
  request: Request,
  page: Response,
  requestId?: string,
): Promise<Response> {
  const { status } = page;
  if (status !== 403 && status !== 503) return page;
  if (!page.headers.get("content-type")?.includes("text/html")) return page;
  const headers = new Headers(page.headers);
  varyAccept({ res: { headers }, header: (name, value) => headers.set(name, value) });
  if (status === 503 && !headers.has("retry-after"))
    headers.set("retry-after", String(OUTAGE_RETRY_AFTER_SECONDS));
  if (negotiateErrorAccept(request.headers.get("Accept")).type !== "application/json")
    return new Response(page.body, { status, headers });
  await page.body?.cancel();
  headers.delete("content-length");
  headers.delete("content-type");
  const reference = safeRequestId(requestId);
  const body = status === 403 ? forbiddenJsonBody(reference) : outageJsonBody(reference);
  return Response.json(body, { status, headers });
}

export function nonOwnerProfileWrite(c: Context): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(403);
  if (acceptsJson(c.req.header("accept"))) {
    return jsonRefusal(c, "forbidden", 403, { message: "You can only edit your own profile." });
  }
  return c.html(errorDocument({ code: 403, ownProfileOnly: true }));
}

export function gone(c: Context): Response | Promise<Response> {
  c.header("cache-control", "private, no-store");
  varyAccept(c);
  c.status(410);
  if (isFeedErrorPath(c.req.path)) {
    return memberReadActive() ? bufferedMemberText(c, "Gone", 410) : c.text("Gone", 410);
  }
  if (
    jsonOnlyEventRequest(c) ||
    c.req.path.startsWith("/api/") ||
    outageRepresentation(c) === "application/json"
  ) {
    const requestId = supportReference(c);
    const body = {
      reason: "gone",
      message: "This page is gone.",
      ...(requestId === undefined ? {} : { request_id: requestId }),
    };
    return memberReadActive() ? bufferedMemberJson(c, body, 410) : c.json(body);
  }
  const page = errorDocument({ code: 410, supportReference: supportReference(c) });
  return memberReadActive() ? bufferedMemberHtml(c, page, 410) : c.html(page);
}

export function maintenanceHandler(
  retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS,
): (c: Context) => Response | Promise<Response> {
  return (c) => {
    c.header("Retry-After", String(clampOutageRetryAfter(retryAfter)));
    c.header("cache-control", "no-store, private");
    c.status(503);
    return c.html(errorDocument({ code: 503, supportReference: supportReference(c) }));
  };
}
