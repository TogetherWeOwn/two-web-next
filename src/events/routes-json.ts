// JSON/ETag responses for the event collection and individual events.
import { dbFor } from "../admin/db";
import type { Session } from "../env";
import { OUTAGE_RETRY_AFTER_SECONDS } from "../error-responses";
import { etagFor, matchesIfNoneMatch } from "../http/conditional";
import { loginUrl } from "../islands/contracts";
import { safeNext } from "../join/service";
import { FACEBOOK_EVENT_SOURCE } from "./campaign-links";
import { canonicalEventKey, eventKeyAllowed } from "./keys";
import { KIT_EVENT_COLLECTION_ROUTE } from "./kit-json-routes";
import { getPublicEvent, JSON_DEFAULT_LIMIT, JSON_MAX_LIMIT, listJson } from "./reads";
import { waitlistPosition } from "./waitlist";
import type { PublicEventCollectionDto } from "../public-data/contracts";
import { publicEventJson, eventJson, type App, type SessionReader } from "./routes-shared";

import { eventReadQuery, eventReadRedirect, honoEventRead, type EventRead } from "./read-request";

async function jsonSession(
  request: Request,
  headers: Headers,
  readFragmentSession: () => Promise<Session | null>,
): Promise<Session | Response> {
  headers.set("cache-control", "private, no-store");
  headers.set("vary", "Cookie, Accept");
  // Non-rotating: JSON polling must not consume the browser's session cookie.
  const session = await readFragmentSession();
  if (session) return session;
  const ranges = (request.headers.get("accept") ?? "")
    .toLowerCase()
    .split(",")
    .map((range) => {
      const [type, ...parameters] = range.split(";").map((part) => part.trim());
      const weights = parameters.filter((parameter) => /^q\s*=/.test(parameter));
      const quality = weights[0]?.replace(/^q\s*=\s*/, "") ?? "1";
      const accepted =
        weights.length <= 1 &&
        /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) &&
        Number(quality) > 0;
      return { type, accepted };
    });
  // Any explicit JSON range keeps mixed clients on the JSON refusal path.
  if (
    ranges.some((range) => range.type === "text/html" && range.accepted) &&
    !ranges.some((range) => range.type === "application/json")
  ) {
    const url = new URL(request.url);
    return eventReadRedirect(headers, loginUrl(safeNext(url.pathname + url.search)), 302);
  }
  return Response.json({ error: "unauthenticated" }, { status: 401, headers });
}

async function jsonResponse(request: Request, headers: Headers, value: unknown): Promise<Response> {
  const body = JSON.stringify(value);
  const etag = await etagFor(body, "SHA-1");
  headers.set("cache-control", "private, no-cache");
  headers.set("etag", etag);
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-type", "application/json; charset=UTF-8");
  return new Response(body, { headers });
}

function readUnavailable(headers: Headers): Response {
  headers.set("retry-after", String(OUTAGE_RETRY_AFTER_SECONDS));
  return Response.json({ error: "db_unavailable" }, { status: 503, headers });
}

export async function eventDetailJson(
  { request, env, headers, admit }: EventRead,
  readKey: () => string,
  readFragmentSession: () => Promise<Session | null>,
): Promise<Response> {
  const limited = await admit();
  if (limited) return limited;
  const key = readKey();
  const canonical = canonicalEventKey(key);
  const url = new URL(request.url);
  if (canonical && eventReadQuery(url, "source") === FACEBOOK_EVENT_SOURCE) {
    headers.set("cache-control", "no-store");
    return eventReadRedirect(headers, `/e/${canonical}?source=${FACEBOOK_EVENT_SOURCE}`, 302);
  }
  // Canonicalize ULIDs before session or event reads. Demo keys and
  // unrecognized keys continue to the usual session gate and key check.
  if (canonical && canonical !== key) {
    return eventReadRedirect(headers, `/events/${encodeURIComponent(canonical)}${url.search}`, 301);
  }
  const session = await jsonSession(request, headers, readFragmentSession);
  if (session instanceof Response) return session;
  if (!eventKeyAllowed(key, env.APP_URL))
    return Response.json({ error: "not_found" }, { status: 404, headers });
  const db = await dbFor({ env });
  if (!db) return readUnavailable(headers);
  const e = await getPublicEvent(db, key);
  if (!e) return Response.json({ error: "not_found" }, { status: 404, headers });
  if (e.status === "draft" && !session.moderator)
    return Response.json({ error: "forbidden" }, { status: 403, headers });
  if (e.status === "cancelled")
    return Response.json(
      {
        reason: "event_cancelled",
        message: "This event was cancelled.",
        event_key: e.eventKey,
        status: e.status,
      },
      { status: 410, headers },
    );
  if (e.status === "draft") headers.set("x-robots-tag", "noindex, nofollow");
  const position = await waitlistPosition(db, e.id, session.id);
  return jsonResponse(request, headers, { data: { ...eventJson(e), waitlist_position: position } });
}

export async function eventCollectionJson(
  { request, env, headers, admit }: EventRead,
  readFragmentSession: () => Promise<Session | null>,
): Promise<Response> {
  // Same shared budget as the sibling pages and feeds, before session and
  // event-store reads. Admitted guests keep the 401; exhausted callers get
  // the shared 429 with no session or DB work.
  const limited = await admit();
  if (limited) return limited;
  const session = await jsonSession(request, headers, readFragmentSession);
  if (session instanceof Response) return session;
  const db = await dbFor({ env });
  if (!db) return readUnavailable(headers);
  const url = new URL(request.url);
  const limitRaw = eventReadQuery(url, "per_page") ?? eventReadQuery(url, "limit") ?? "";
  const limit = /^[+-]?\d+$/.test(limitRaw)
    ? Math.max(1, Math.min(Number(limitRaw), JSON_MAX_LIMIT))
    : JSON_DEFAULT_LIMIT;
  const pageRaw = eventReadQuery(url, "page") ?? "1";
  // Strict like parseAttendeePageParam and the admin table viewers: the full
  // string must be a positive integer (parseInt would accept "2x" as 2).
  // Missing, malformed, nonpositive, fractional, padded or hex values fall
  // back to page 1; listJson still clamps valid past-end pages to the last.
  const page = /^[1-9]\d*$/.test(pageRaw) ? Number(pageRaw) : 1;
  const eventKeyRaw = eventReadQuery(url, "event_key");
  if (eventKeyRaw !== undefined && !eventKeyAllowed(eventKeyRaw, env.APP_URL))
    return Response.json({ error: "invalid_event_key" }, { status: 422, headers });
  // ULIDs are stored uppercase: resolve an admitted alias in another letter
  // case to the canonical key before lookup. Seed keys are already canonical
  // (canonicalEventKey is null), so they pass through unchanged.
  const eventKey =
    eventKeyRaw === undefined ? undefined : (canonicalEventKey(eventKeyRaw) ?? eventKeyRaw);
  // listJson bounds the scan to the last page (the COUNT runs first), so
  // the response echoes the clamped page rather than the raw request.
  const {
    rows,
    total,
    page: clamped,
  } = await listJson(db, {
    limit,
    offset: (page - 1) * limit,
    eventKey,
  });
  const data = rows.map(publicEventJson);
  const response: PublicEventCollectionDto = {
    data,
    page: clamped,
    limit,
    meta: {
      current_page: clamped,
      per_page: limit,
      total,
      last_page: Math.max(1, Math.ceil(total / limit)),
    },
  };
  return jsonResponse(request, headers, response);
}

export function registerJsonRoutes(app: App, readFragmentSession: SessionReader): void {
  app.get(KIT_EVENT_COLLECTION_ROUTE.path, (c) =>
    honoEventRead(c, (input) => eventCollectionJson(input, () => readFragmentSession(c))),
  );
}
