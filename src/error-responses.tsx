import type { Context } from "hono";
import { adminWayBack } from "./admin-wayback";
import { alertRequestError } from "./alerts";
import { isDatabaseUnavailable } from "./db/errors";
import {
  BadRequestPage,
  ForbiddenPage,
  GonePage,
  InternalErrorPage,
  MaintenancePage,
  NotFoundPage,
  OwnProfileOnlyPage,
  PayloadTooLargePage,
  RateLimitedPage,
  renderErrorDocument,
} from "./error-pages";
import type { SuggestedEvent } from "./events/suggestions";
import { negotiateErrorAccept } from "./http/accepts";
import { BRANDED_NOT_FOUND } from "./http/not-found";
import { inviteDestination } from "./invite";
import {
  bufferedMemberHtml,
  bufferedMemberJson,
  bufferedMemberText,
  memberReadActive,
} from "./member-reads";
import { jsonRefusal, refusalBody } from "./json-refusal";
import { cachedNotFoundSuggestions } from "./not-found-suggestions";
import { acceptsJson } from "./media-type";
import { requestRoute, safeRequestId } from "./request-log";

function supportReference(c: Context): string | undefined {
  return safeRequestId(c.get("requestId"));
}

// Host refusals use only this shell, never the optional DB lookup.
export function notFoundResponse(
  c: Context,
  suggestions: SuggestedEvent[] = [],
): Response | Promise<Response> {
  const { status, headers } = BRANDED_NOT_FOUND;
  if (memberReadActive()) {
    // Only this known shell classifies a missing route; arbitrary 404 responses
    // and prior queries still must satisfy the ordinary read boundary.
    if (c.get("adminActor"))
      c.set("access", { resource: "not-found", action: "view", route: "admin.not-found" });
    return bufferedMemberHtml(c, <NotFoundPage suggestions={suggestions} />, status);
  }
  c.header("cache-control", headers["cache-control"]);
  c.status(status);
  return c.html(<NotFoundPage suggestions={suggestions} />, undefined, {
    "Content-Type": headers["content-type"],
  });
}

export async function notFoundHandler(c: Context): Promise<Response> {
  return notFoundResponse(c, await cachedNotFoundSuggestions(c.env, c.req.path));
}

export function internalErrorHandler(
  err: unknown,
  c: Context,
  // Detached handlers supply their registered label without consulting the request URL.
  routeLabel = requestRoute(c),
): Response | Promise<Response> {
  alertRequestError(err, {
    method: c.req.method,
    route: routeLabel,
    requestId: c.get("requestId"),
  });
  if (memberReadActive()) {
    // Keep the log class-only; the alert above has the same privacy boundary.
    console.error("Member request failed; refusing contents.", {
      exception: err instanceof Error ? err.constructor.name : "unknown",
      request_id: safeRequestId(c.get("requestId")),
    });
    return bufferedMemberText(c, "Member data is temporarily unavailable.", 503);
  }
  if (isDatabaseUnavailable(err)) return databaseUnavailable(c);
  c.header("cache-control", "no-store, private");
  c.status(500);
  return c.html(
    <InternalErrorPage
      inviteUrl={inviteDestination(c.env?.DISCORD_INVITE_URL)}
      supportReference={supportReference(c)}
    />,
  );
}

// Generic error fallback for endpoint failures outside a route's own error envelope.
export async function unhandledEndpointError(
  err: unknown,
  request: Request,
  route: string,
  inviteUrl: string,
  requestId: string | undefined,
  headers = new Headers(),
): Promise<Response> {
  alertRequestError(err, { method: request.method, route, requestId });
  if (isDatabaseUnavailable(err))
    return endpointDatabaseUnavailable(request, inviteUrl, requestId, headers);
  headers.set("cache-control", "no-store, private");
  headers.set("content-type", "text/html; charset=UTF-8");
  const supportReference = safeRequestId(requestId);
  const page = (
    <InternalErrorPage
      inviteUrl={inviteDestination(inviteUrl)}
      supportReference={supportReference}
    />
  );
  return new Response(await renderErrorDocument(page), { status: 500, headers });
}

export async function endpointDatabaseUnavailable(
  request: Request,
  inviteUrl: string,
  requestId: string | undefined,
  headers: Headers,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  headers.set("cache-control", "no-store, private");
  headers.set("retry-after", String(OUTAGE_RETRY_AFTER_SECONDS));
  varyErrorAccept(headers);
  const supportReference = safeRequestId(requestId);
  if (
    jsonOnlyEventPath(path, request.method) ||
    negotiateErrorAccept(request.headers.get("Accept")).type === "application/json"
  )
    return Response.json(outageJsonBody(supportReference), { status: 503, headers });
  const page = (
    <MaintenancePage inviteUrl={inviteDestination(inviteUrl)} supportReference={supportReference} />
  );
  headers.set("content-type", "text/html; charset=UTF-8");
  return new Response(await renderErrorDocument(page), { status: 503, headers });
}

/** Fetch twin of the same-origin refusal for Ops routes. */
export async function opsCrossOriginResponse(
  request: Request,
  inviteUrl: string,
  requestId?: string,
): Promise<Response> {
  const headers = { "cache-control": "no-store, private", vary: "Accept" };
  if (!negotiateErrorAccept(request.headers.get("Accept")).prefersHtml) {
    return Response.json(refusalBody("cross_origin", requestId), { status: 403, headers });
  }
  const page = (
    <ForbiddenPage
      inviteUrl={inviteDestination(inviteUrl)}
      supportReference={safeRequestId(requestId)}
    />
  );
  return new Response(await renderErrorDocument(page), {
    status: 403,
    headers: { ...headers, "content-type": "text/html; charset=UTF-8" },
  });
}

// Merge Accept into Vary (preserving any existing dimensions such as Origin
// or Cookie) rather than overwriting the header.
export function varyAccept(c: Context) {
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

export function varyErrorAccept(headers: Headers): void {
  const current = headers.get("vary");
  if (!current?.split(",").some((part) => part.trim().toLowerCase() === "accept")) {
    headers.set("vary", current ? `${current}, Accept` : "Accept");
  }
}

// One 429 shape for every throttle (ports ThrottleEnvelope::render): JSON
// callers get the {code, reason, message, retry_after, next} envelope,
// browsers get the branded page — both with the Retry-After header. Default
// 60 s, min 1 s.
// Wired by the RSVP writes (src/events/routes.tsx, W9). Uses the same
// quality/specificity/q=0 selector as outageRepresentation so that explicit
// JSON q=0, mixed-case, wildcard, and machine-only contracts behave
// consistently; always emits private no-store + Vary: Accept. Feed paths
// keep their non-HTML contract (same branch as 403/410): a throttled feed
// reader's parser gets plain text, never the branded page or the envelope.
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
    <RateLimitedPage
      inviteUrl={inviteDestination(c.env?.DISCORD_INVITE_URL)}
      supportReference={supportReference(c)}
      adminBack={adminWayBack(c.req.path) ?? undefined}
    />,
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

/** Negotiated refusal for public endpoints that use the branded 429 contract. */
export async function publicRateLimitResponse(
  request: Request,
  inviteUrl: string,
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
  const path = new URL(request.url).pathname;
  if (format === "feed" || isFeedErrorPath(path)) {
    headers.set("content-type", "text/plain; charset=UTF-8");
    return new Response("Too many requests", { status: 429, headers });
  }
  if (
    jsonOnlyEventPath(path, request.method) ||
    negotiateErrorAccept(request.headers.get("Accept")).type === "application/json"
  ) {
    return Response.json(rateLimitJsonBody(n, reference), { status: 429, headers });
  }
  const page = (
    <RateLimitedPage inviteUrl={inviteDestination(inviteUrl)} supportReference={reference} />
  );
  headers.set("content-type", "text/html; charset=UTF-8");
  return new Response(await renderErrorDocument(page), { status: 429, headers });
}

// Match the JSON-only event contracts before a handler can run (e.g. session
// lookup failure). GET /events and admin/profile browser forms still negotiate.
function jsonOnlyEventRequest(c: Context): boolean {
  return jsonOnlyEventPath(c.req.path, c.req.method);
}

function jsonOnlyEventPath(path: string, method: string): boolean {
  method = method.toUpperCase();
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

// Existing machine refusals keep their exact bytes unless a browser explicitly
// prefers HTML with q>0. Fetch's absent/wildcard Accept is not a browser
// opt-in, and an explicit text/html;q=0 exclusion keeps the legacy bytes.
// Callers merge Vary: Accept even when retaining the legacy representation.
export function prefersHtmlError(c: Context): boolean {
  if (jsonOnlyEventRequest(c) || c.req.path.startsWith("/api/") || isFeedErrorPath(c.req.path)) {
    return false;
  }
  return negotiateErrorAccept(c.req.header("Accept")).prefersHtml;
}

// Static upload-refusal messages, shared by the generic envelopes and the
// /mcp transport errors so the surfaces cannot drift.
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

/** Negotiated upload errors for the public staging probes. */
export async function probeUploadRefusal(
  request: Request,
  status: 400 | 413,
  requestId?: string,
): Promise<Response> {
  if (negotiateErrorAccept(request.headers.get("Accept")).type === "application/json")
    return apiUploadRefusal(status, requestId);
  const back = payloadTooLargeReturn(new URL(request.url).pathname);
  const page =
    status === 413 ? (
      <PayloadTooLargePage
        returnHref={back.href}
        returnLabel={back.label}
        supportReference={safeRequestId(requestId)}
      />
    ) : (
      <BadRequestPage />
    );
  return new Response(await renderErrorDocument(page), {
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

// Malformed input shares the established 403/413 negotiation, while feed
// readers retain the original plaintext upload refusal. /mcp uploads answer
// the documented JSON-RPC error whatever Accept says.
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
  const page = <BadRequestPage />;
  return memberReadActive() ? bufferedMemberHtml(c, page, 400) : c.html(page);
}

// The single default every Hono outage 503 emits as its Retry-After header,
// so machine clients back off uniformly. Matches the 429 default.
export const OUTAGE_RETRY_AFTER_SECONDS = 60;

// 429-identical clamp (see rateLimitExceeded): floor, non-finite falls back
// to the constant, minimum 1.
export function clampOutageRetryAfter(retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS): number {
  const parsed = Math.floor(retryAfter);
  return Number.isFinite(parsed) ? Math.max(1, parsed) : OUTAGE_RETRY_AFTER_SECONDS;
}

// Shared outage envelope: no session/data reads, no driver details. Explicit
// JSON endpoints may opt in even without an Accept header.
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
  return c.html(
    <MaintenancePage
      inviteUrl={inviteDestination(c.env?.DISCORD_INVITE_URL)}
      supportReference={supportReference(c)}
    />,
  );
}

function outageJsonBody(requestId: string | undefined) {
  return {
    error: "db_unavailable",
    message: "The service is temporarily unavailable. Try again shortly.",
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}

// Buffered twin of databaseUnavailable for responses built INSIDE a
// memberReadBoundary (profile reads, event detail): the same negotiated
// outage envelope, released through the capture instead of beside it. A
// direct databaseUnavailable call here would fail the capture.response
// identity check and refuse the page it just built.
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
    <MaintenancePage
      inviteUrl={inviteDestination(c.env?.DISCORD_INVITE_URL)}
      supportReference={supportReference(c)}
    />,
    503,
  );
}

// Over-cap 413 recovery: member-write surfaces return to their form so an
// oversized save lands back at the editor instead of a homepage dead end.
// Unknown and admin paths keep the homepage return. The href is derived from
// c.req.path only (never the query string), is anchored to a single leading
// slash so it cannot turn protocol-relative, and is JSX-escaped at render.
function payloadTooLargeReturn(path: string): { href: string; label: string } {
  if (/^\/members\/[^/]+$/.test(path)) {
    return { href: path, label: "Back to your profile" };
  }
  const rsvp = /^\/e\/([^/]+)\/rsvp$/.exec(path);
  if (rsvp) {
    return { href: `/e/${rsvp[1]}`, label: "Back to the event" };
  }
  // Distinct from the home escape hatch below it: when the return IS the
  // homepage, two identical "Back to the homepage" links read as a bug.
  return { href: "/", label: "Continue to the homepage" };
}

// Like the shared 429 response: one static envelope for API/JSON callers,
// a branded page for browsers, and no request body, field names or stack traces.
// The /api/ prefix and the JSON-only event write methods are the fixed
// machine-only contracts (return JSON even if Accept prefers HTML or is
// absent); otherwise delegates to the quality selector so that q=0,
// specificity, case and wildcards match the outage contract. Always sets
// private no-store + Vary: Accept (merged). /mcp uploads answer the
// documented JSON-RPC error whatever Accept says.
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
  const back = payloadTooLargeReturn(c.req.path);
  return c.html(
    <PayloadTooLargePage
      returnHref={back.href}
      returnLabel={back.label}
      supportReference={supportReference(c)}
    />,
  );
}

// Feed contracts stay non-HTML: a calendar/RSS/Markdown caller never receives
// the branded shell. Mirrors the per-event ICS draft refusal ("Forbidden") and
// the ai-friendly Markdown envelope, so error helpers cannot swallow them.
function isFeedErrorPath(path: string): boolean {
  return /\.rss$|\.ics$|\.md$|^\/llms\.txt$/.test(path);
}

// Branded 403: one static envelope for API/JSON callers, plain
// text for feed paths (the existing draft-ICS contract), and the branded page
// for browsers. Machine-only event writes and /api/ return JSON even when
// Accept prefers HTML or is absent. Always private no-store + Vary: Accept.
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
    const requestId = supportReference(c);
    const body = {
      error: "forbidden",
      message: "You do not have access to this.",
      ...(requestId === undefined ? {} : { request_id: requestId }),
    };
    return memberReadActive() ? bufferedMemberJson(c, body, 403) : c.json(body);
  }
  const page = (
    <ForbiddenPage
      inviteUrl={inviteDestination(c.env?.DISCORD_INVITE_URL)}
      supportReference={supportReference(c)}
    />
  );
  return memberReadActive() ? bufferedMemberHtml(c, page, 403) : c.html(page);
}

// 403 for a signed-in member writing another member's profile (profile write
// admission; UserPolicy::updateProfile is owner-only). Only the member's own
// profile can be edited, so the recovery links back to the viewer's profile —
// never the join-to-unlock path and never the refused target. JSON callers get
// the machine envelope (the write-path 422 pattern: any exact JSON range
// selects JSON); browsers get the branded page. Always private no-store +
// Vary: Accept. No session, store or target reads.
export function nonOwnerProfileWrite(c: Context): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  c.status(403);
  if (acceptsJson(c.req.header("accept"))) {
    return jsonRefusal(c, "forbidden", 403, { message: "You can only edit your own profile." });
  }
  return c.html(<OwnProfileOnlyPage />);
}

// Branded 410 for explicitly retired documents. Unknown and
// URL-freeze-retired paths stay 404; cancelled events keep their dedicated
// EventGonePage. Same negotiation as 403: JSON envelope for machine callers,
// plain text for feeds, branded shell for browsers. Gone is
// viewer-independent, so the cache header is private, no-store.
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
  const page = <GonePage supportReference={supportReference(c)} />;
  return memberReadActive() ? bufferedMemberHtml(c, page, 410) : c.html(page);
}

export function maintenanceHandler(
  inviteUrl: string,
  retryAfter: number = OUTAGE_RETRY_AFTER_SECONDS,
): (c: Context) => Response | Promise<Response> {
  return (c) => {
    c.header("Retry-After", String(clampOutageRetryAfter(retryAfter)));
    c.header("cache-control", "no-store, private");
    c.status(503);
    return c.html(<MaintenancePage inviteUrl={inviteUrl} supportReference={supportReference(c)} />);
  };
}
