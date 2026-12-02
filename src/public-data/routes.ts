// Bounded public read API: GET /api/public/events, /api/public/events/:key,
// /api/public/community, /api/public/join, plus GET /openapi.json.
//
// Session-free by construction: these handlers never read a session or a
// cookie, and the cache key carries method + path + clamped paging only.
// Every representation is published-only and byte-identical for anonymous
// viewers, cookie-bearing guests and moderator sessions — that is the cache
// isolation, and test/api-public-events.test.ts pins it. The session-gated
// /events.json contract is untouched.
import type { Hono } from "hono";
import { dbFor } from "../admin/db";
import { containsControlCharacters } from "../admin/validation-shared";
import { alertRequestError } from "../alerts";
import { readCounts, type Counts } from "../counts";
import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { varyErrorAccept } from "../error-responses";
import { robotsTagFor } from "../http/robots";
import { getPublicApiEvent, listPublicApiEvents, type PublicApiEvent } from "../events/reads";
import { eventReadQuery, honoEventRead, type EventRead } from "../events/read-request";
import { etagFor, matchesIfNoneMatch } from "../http/conditional";
import {
  exceedsCodePointLimit,
  exceedsUtf8ByteLimit,
  fitsUtf8ByteLimit,
} from "../http/length-limit";
import { inviteDestination } from "../invite";
import { wallDateIso, wallTimeHm } from "../islands/contracts";
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../mcp/identity";
import { JOIN_INTRO } from "../screens/join";
import {
  API_PUBLIC_BOUNDS,
  PUBLIC_API_GAME_MAX_LENGTH,
  PUBLIC_DATA_ERROR_NEXT,
  PUBLIC_DATA_INTERNAL_MESSAGE,
  PUBLIC_EVENT_STATUS,
  parsePublicEventId,
  type CommunitySnapshotDto,
  type JoinHandoffDto,
  type PublicApiEventCollectionDto,
  type PublicApiEventDto,
  type PublicDataErrorDto,
  type PublicEventId,
} from "./contracts";
import {
  apiPublicCacheGeneration,
  apiPublicCacheKey,
  findCachedClampTarget,
  readApiPublicCache,
  writeApiPublicCache,
  type ApiPublicCacheEntry,
} from "./cache";
import { getOpenApiDocument } from "./openapi";
import { PUBLIC_API_PATHS } from "./kit-routes";
import { apiError } from "./unknown-path";
import { parseRetryAfterSeconds } from "../jobs/retry-delay";

const PUBLIC_MAX_AGE = "public, max-age=60";
const TEXT = new TextEncoder();

/**
 * Unexpected fault on an event read: alert once with the class fingerprint
 * (the same privacy boundary as the global handler — class, never message)
 * and answer the static `internal` envelope, never branded HTML, exception
 * text, SQL or row data. Transport failures stay on the 503 path.
 */
function internalFault(
  { request, requestId, headers }: EventRead,
  err: unknown,
  route: string,
): Response {
  alertRequestError(err, {
    method: request.method,
    route,
    requestId,
  });
  varyErrorAccept(headers);
  return apiError(requestId, "internal", PUBLIC_DATA_INTERNAL_MESSAGE, 500, headers);
}

function unavailable({ requestId, headers }: EventRead): Response {
  return apiError(requestId, "unavailable", "Event data is temporarily unavailable.", 503, headers);
}

/** Public API denials keep the API envelope and validate the upstream Retry-After once. */
async function admitted({ admit, requestId, headers }: EventRead): Promise<Response | null> {
  const limited = await admit();
  if (!limited) return null;
  const retryAfterSeconds = parseRetryAfterSeconds(limited.headers.get("retry-after")) ?? 60;
  const vary = limited.headers.get("vary");
  if (vary) headers.set("vary", vary);
  const body: PublicDataErrorDto = {
    error: {
      code: "rate_limited",
      message: `Too many requests. Try again in ${retryAfterSeconds} seconds.`,
      request_id: requestId,
      next: PUBLIC_DATA_ERROR_NEXT.rate_limited,
    },
  };
  headers.set("retry-after", String(retryAfterSeconds));
  headers.set("cache-control", "no-store, private");
  return Response.json(body, { status: 429, headers });
}

/** Legacy event-JSON key order, with a nullable going count. */
export function serializeEvent(e: PublicApiEvent): PublicApiEventDto {
  const wall = (d: Date) => `${wallDateIso(d, e.timezone)} ${wallTimeHm(d, e.timezone)}`;
  return {
    event_key: e.eventKey as PublicEventId,
    title: e.title,
    game: e.game,
    description: e.description,
    starts_at: e.startsAt.toISOString(),
    ends_at: e.endsAt.toISOString(),
    starts_at_local: wall(e.startsAt),
    ends_at_local: wall(e.endsAt),
    timezone: e.timezone,
    location: e.location,
    capacity: e.capacity,
    going_count: e.goingCount,
    // Attributable `going_count` can read a free seat a nameless row already
    // holds, so the occupancy aggregate ships beside it for spots/full math.
    // Both degrade to null (never 0) when the rollup is unavailable.
    going_occupancy: e.goingOccupancy ?? e.goingCount,
    status: PUBLIC_EVENT_STATUS,
    rsvp_open: e.rsvpOpen,
    synced_to_discord: e.discordEventId !== null,
  };
}

/**
 * Collection envelope: rows are never dropped, so paging stays stable.
 * Shared with the MCP tools so the REST and MCP envelopes cannot drift.
 */
export function serializeEventCollection(
  data: PublicApiEventDto[],
  total: number,
  page: number,
  limit: number,
): PublicApiEventCollectionDto {
  return {
    data,
    page,
    limit,
    meta: {
      current_page: page,
      per_page: limit,
      total,
      last_page: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

/**
 * Community snapshot projection. Shared with the MCP tools so the REST and
 * MCP representations cannot drift: null counts when collectors are down,
 * never 0.
 */
export function serializeCommunity(counts: Counts): CommunitySnapshotDto {
  return {
    member_count: counts.memberCount,
    online_count: counts.onlineCount,
    ranks: counts.ranks.map((rank) => ({
      key: rank.key,
      label: rank.label,
      member_count: rank.memberCount,
    })),
  };
}

/**
 * Discord join handoff. Shared with the MCP tools; database-free like the
 * /join leaf, env config only.
 */
export function serializeJoin(env: Env): JoinHandoffDto {
  return {
    intro: JOIN_INTRO,
    invite_url: inviteDestination(env.DISCORD_INVITE_URL),
  };
}

/**
 * Irreducible byte-cap overflow: the event representation still exceeds
 * maxBytes after every trimmable description is exhausted. Callers map this
 * to the existing static unavailable envelope; the message stays generic so
 * it can never leak row content.
 */
export class EventByteCapExceededError extends Error {
  constructor() {
    super("Event representation exceeds the public byte cap.");
    this.name = "EventByteCapExceededError";
  }
}

// The serverInfo stamp the MCP SDK adds to result `_meta` on newer protocols.
const MCP_SERVER_INFO_META = JSON.stringify({
  "io.modelcontextprotocol/serverInfo": { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
});

function eventResultJson(body: string, notice?: string): string {
  const noticeBlock =
    notice === undefined ? "" : `,${JSON.stringify({ type: "text", text: notice })}`;
  return `{"content":[{"type":"text","text":${JSON.stringify(body)}}${noticeBlock}],"structuredContent":${body},"resultType":"complete","_meta":${MCP_SERVER_INFO_META}}`;
}

/**
 * Bytes of the largest serialized MCP tool result that carries this event
 * body: the text copy (string-escaped), the structuredContent copy, the
 * optional trimmed-result notice block, and the `resultType` and serverInfo
 * `_meta` the SDK adds on newer protocols. Older protocols omit those stamps,
 * so their results are smaller. The JSON-RPC envelope (the client-chosen id)
 * and SSE/HTTP framing are not counted.
 */
export function eventResultBytes(body: string, notice?: string): number {
  return TEXT.encode(eventResultJson(body, notice)).byteLength;
}

/**
 * MCP notices for a trimmed event result: they say the text was shortened
 * (possibly to empty when little room remains) and where to read more. REST
 * fits with the same notice reserved, so the REST and MCP bytes stay equal.
 */
export const LIST_EVENTS_TRIMMED_NOTICE =
  'Some descriptions were shortened to fit the 32 KiB result limit: most end in "…", and one may be empty when little room remains. No rows were dropped. For longer descriptions, call list_events with a smaller per_page and step page up to meta.last_page to refetch the full text. For a single uppercase-ULID event, call get_event with its event_key.';

export function getEventTrimmedNotice(eventKey: string): string {
  return `This description was shortened to fit the 32 KiB result limit and ends in "…". The full text is on the public event page at /e/${eventKey}.`;
}

export type FittedEventBody = { body: string; trimmed: boolean };

/**
 * Fits a collection inside the byte cap by halving the longest description
 * until the MCP tool result for the wrapped body, plus the trimmed notice,
 * fits (see eventResultBytes). REST serves the same fitted bytes, so the REST
 * body is always smaller and the two surfaces never drift. Shortened
 * descriptions end in …; rows are never dropped, so paging stays stable.
 * Always terminates: a one-character description collapses to empty. Throws
 * EventByteCapExceededError when no description remains but the body still
 * exceeds the cap — irreducible metadata (title/game/location) must refuse,
 * never return oversized.
 */
export function fitByteBudget(
  rows: PublicApiEventDto[],
  maxBytes: number,
  wrap: (rows: PublicApiEventDto[]) => unknown,
  notice: string,
): FittedEventBody {
  let body = JSON.stringify(wrap(rows));
  if (fitsUtf8ByteLimit(eventResultJson(body), maxBytes)) return { body, trimmed: false };
  for (;;) {
    let longest: PublicApiEventDto | null = null;
    for (const row of rows) {
      if (
        row.description &&
        (!longest?.description || row.description.length > longest.description.length)
      )
        longest = row;
    }
    if (!longest?.description) throw new EventByteCapExceededError();
    // Cut on code points, not UTF-16 units: slicing astral characters
    // (emoji, some CJK) mid-pair emits a lone surrogate that strict JSON
    // decoders reject. Array.from splits on whole code points.
    const codePoints = Array.from(longest.description);
    longest.description =
      codePoints.length <= 1
        ? ""
        : `${codePoints.slice(0, Math.ceil(codePoints.length / 2) - 1).join("")}…`;
    body = JSON.stringify(wrap(rows));
    if (fitsUtf8ByteLimit(eventResultJson(body, notice), maxBytes)) return { body, trimmed: true };
  }
}

/**
 * Remaining TTL, rounded down: a hit served 59 s after the write tells the
 * downstream cache `max-age=1`, never a fresh full window, so downstream
 * freshness can never extend past the original expiry. A sub-second
 * remainder — or a hit that crosses expiry between the cache read and this
 * second clock sample — answers `max-age=0`: immediately stale, revalidate.
 */
function remainingMaxAge(expiresAt: number, now: number): number {
  return Math.max(0, Math.floor((expiresAt - now) / 1000));
}

function cachedEntry(request: Request, entry: ApiPublicCacheEntry): Response {
  const cacheControl = entry.headers["cache-control"]!.replace(
    /max-age=\d+/,
    `max-age=${remainingMaxAge(entry.expiresAt, Date.now())}`,
  );
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), entry.headers.etag!)) {
    return new Response(null, {
      status: 304,
      headers: { etag: entry.headers.etag!, "cache-control": cacheControl },
    });
  }
  // Fresh object: the stored headers stay untouched for the next hit.
  return new Response(entry.body, { headers: { ...entry.headers, "cache-control": cacheControl } });
}

async function servePublicJson(
  request: Request,
  cacheKey: string,
  value: unknown,
  expectedGeneration?: number,
): Promise<Response> {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const etag = await etagFor(body, "SHA-1");
  const headers = {
    "content-type": "application/json; charset=UTF-8",
    "cache-control": PUBLIC_MAX_AGE,
    etag,
  };
  const settled = writeApiPublicCache(
    cacheKey,
    { status: 200, headers, body },
    Date.now(),
    expectedGeneration,
  );
  // Overtaken by a retire: answer our own bytes, but never as reusable —
  // a full max-age here would keep pre-mutation bytes fresh downstream.
  if (!settled) headers["cache-control"] = "public, max-age=0, must-revalidate";
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: { etag, "cache-control": headers["cache-control"] },
    });
  }
  return new Response(body, { headers });
}

/**
 * Invalid and unknown games share the canonical empty page, but never occupy
 * per-input entries in the shared 64-entry cache. Downstream caching and
 * ETag/304 still apply, unless retirement overtook a database-backed read.
 */
async function emptyEventCollection(
  request: Request,
  expectedGeneration?: number,
): Promise<Response> {
  const body = JSON.stringify(
    serializeEventCollection([], 0, 1, API_PUBLIC_BOUNDS.defaultPageSize),
  );
  const etag = await etagFor(body, "SHA-1");
  const cacheControl =
    expectedGeneration !== undefined && expectedGeneration !== apiPublicCacheGeneration()
      ? "public, max-age=0, must-revalidate"
      : PUBLIC_MAX_AGE;
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag, "cache-control": cacheControl } });
  }
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": cacheControl,
      etag,
    },
  });
}

function parseLimit(raw: string): number {
  return /^[+-]?\d+$/.test(raw)
    ? Math.max(1, Math.min(Number(raw), API_PUBLIC_BOUNDS.maxPageSize))
    : API_PUBLIC_BOUNDS.defaultPageSize;
}

/**
 * Raw page with the documented ceiling applied before any key or offset is
 * built. Missing values, values without an integer prefix and sub-1 values
 * fall back to 1 (never a 422); huge or unsafe integers cap at maxPage so the
 * offset stays a safe integer. Lenient `parseInt` parsing is preserved:
 * "2abc" and "2.9" still read as 2, with optional sign and leading whitespace.
 */
function parsePage(raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1) return 1;
  if (!Number.isSafeInteger(n) || n > API_PUBLIC_BOUNDS.maxPage) return API_PUBLIC_BOUNDS.maxPage;
  return n;
}

export const publicApiHandlers = {
  async events(input: EventRead) {
    const { request, env } = input;
    const refused = await admitted(input);
    if (refused) return refused;
    const url = new URL(request.url);
    // Optional `game` facet: absent reads unfiltered (byte-identical CONTROL);
    // present trims and bounds here, matches case-insensitively exact in the
    // reader as a bound parameter. Present-but-blank, oversized and unknown
    // degrade to the empty page, never a 422 and never unfiltered. The raw
    // value is never reflected in a body, message or header.
    const rawGame = eventReadQuery(url, "game");
    let game: string | null = null;
    let gameKey: string | null = null;
    if (rawGame !== undefined) {
      const trimmed = rawGame.trim();
      if (
        trimmed === "" ||
        exceedsCodePointLimit(trimmed, PUBLIC_API_GAME_MAX_LENGTH) ||
        containsControlCharacters(trimmed)
      ) {
        return emptyEventCollection(request);
      }
      game = trimmed;
      // Cache by the lowercased form so `Chess` and `chess` share one entry;
      // the reader lowercases again for the SQL binding.
      gameKey = trimmed.toLowerCase();
    }
    const limit = parseLimit(eventReadQuery(url, "per_page") ?? eventReadQuery(url, "limit") ?? "");
    const page = parsePage(eventReadQuery(url, "page") ?? "1");
    const canonicalQuery = gameKey
      ? `?limit=${limit}&page=${page}&game=${encodeURIComponent(gameKey)}`
      : `?limit=${limit}&page=${page}`;
    const key = apiPublicCacheKey("GET", "/api/public/events", canonicalQuery);
    const hit = readApiPublicCache(key);
    if (hit) return cachedEntry(request, hit);
    // Out-of-range replay: only an entry at its own last page proves a clamp,
    // so never combine metadata and bytes from different cached snapshots.
    // The game isolates clamps: each game's past-the-end page replays only its
    // own last page.
    const clampTarget = findCachedClampTarget(limit, page, gameKey);
    if (clampTarget !== null && clampTarget !== page) {
      const clampedQuery = gameKey
        ? `?limit=${limit}&page=${clampTarget}&game=${encodeURIComponent(gameKey)}`
        : `?limit=${limit}&page=${clampTarget}`;
      const clampedHit = readApiPublicCache(
        apiPublicCacheKey("GET", "/api/public/events", clampedQuery),
      );
      if (clampedHit) return cachedEntry(request, clampedHit);
    }
    // Fence: a retire that lands while this read is in flight refuses the
    // settle below, so pre-retire bytes never refill the retired entry.
    const generation = apiPublicCacheGeneration();
    const db = await dbFor({ env });
    if (!db) return unavailable(input);
    // A refused socket reads as the 503 envelope; query, serializer and
    // budget faults answer the static 500 envelope, never the branded page.
    let body: string;
    let clamped: number = page;
    try {
      const listed = await listPublicApiEvents(
        db,
        game === null
          ? { limit, offset: (page - 1) * limit }
          : { limit, offset: (page - 1) * limit, game },
      );
      if (!listed) return unavailable(input);
      clamped = listed.page;
      const { rows, total } = listed;
      // A filtered total of zero answers the canonical default empty page,
      // ignoring the requested paging: unknown and hostile games degrade to
      // one representation, never a 422 and never unfiltered rows.
      if (game !== null && total === 0) return await emptyEventCollection(request, generation);
      const payload = serializeEventCollection(rows.map(serializeEvent), total, clamped, limit);
      try {
        ({ body } = fitByteBudget(
          payload.data,
          API_PUBLIC_BOUNDS.maxBodyBytes,
          (trimmed) => ({ ...payload, data: trimmed }),
          LIST_EVENTS_TRIMMED_NOTICE,
        ));
      } catch (err) {
        if (err instanceof EventByteCapExceededError) return unavailable(input);
        throw err;
      }
    } catch (err) {
      if (isDatabaseUnavailable(err)) return unavailable(input);
      return internalFault(input, err, PUBLIC_API_PATHS.events);
    }
    // Final guard: an oversized success is never cached or served.
    if (exceedsUtf8ByteLimit(body, API_PUBLIC_BOUNDS.maxBodyBytes)) return unavailable(input);
    // Store under the clamped page the database answered, never the raw alias:
    // N past-the-end pages occupy one entry and cannot evict page 1. Filtered
    // entries carry the game so games never share bytes.
    const storeQuery = gameKey
      ? `?limit=${limit}&page=${clamped}&game=${encodeURIComponent(gameKey)}`
      : `?limit=${limit}&page=${clamped}`;
    const storeKey = apiPublicCacheKey("GET", "/api/public/events", storeQuery);
    return servePublicJson(request, storeKey, body, generation);
  },

  async event(input: EventRead, readKey: () => string) {
    const { request, env, requestId, headers } = input;
    const refused = await admitted(input);
    if (refused) return refused;
    const raw = readKey();
    // Static message: the rejected key is never reflected.
    if (!parsePublicEventId(raw))
      return apiError(requestId, "invalid_request", "That event key is not valid.", 422, headers);
    const key = apiPublicCacheKey("GET", `/api/public/events/${raw}`, "");
    const hit = readApiPublicCache(key);
    if (hit) return cachedEntry(request, hit);
    // Fence: same as the collection route — a retire that lands mid-read
    // refuses the settle, so a deferred 200 never resurrects a retired entry.
    const generation = apiPublicCacheGeneration();
    const db = await dbFor({ env });
    if (!db) return unavailable(input);
    // A refused socket reads as the 503 envelope; query, serializer and
    // budget faults answer the static 500 envelope, never the branded page.
    let body: string;
    try {
      const row = await getPublicApiEvent(db, raw);
      if (!row)
        return apiError(requestId, "not_found", "No published event with that key.", 404, headers);
      const [dto] = [serializeEvent(row)];
      try {
        ({ body } = fitByteBudget(
          [dto!],
          API_PUBLIC_BOUNDS.maxBodyBytes,
          (trimmed) => trimmed[0],
          getEventTrimmedNotice(dto!.event_key),
        ));
      } catch (err) {
        if (err instanceof EventByteCapExceededError) return unavailable(input);
        throw err;
      }
    } catch (err) {
      if (isDatabaseUnavailable(err)) return unavailable(input);
      return internalFault(input, err, PUBLIC_API_PATHS.event);
    }
    // Final guard: an oversized success is never cached or served.
    if (exceedsUtf8ByteLimit(body, API_PUBLIC_BOUNDS.maxBodyBytes)) return unavailable(input);
    return servePublicJson(request, key, body, generation);
  },

  async community(input: EventRead) {
    const { request, env } = input;
    const refused = await admitted(input);
    if (refused) return refused;
    const key = apiPublicCacheKey("GET", PUBLIC_API_PATHS.community, "");
    const hit = readApiPublicCache(key);
    if (hit) return cachedEntry(request, hit);
    // readCounts never throws: missing collectors degrade to nulls, never 0.
    const payload = serializeCommunity(await readCounts(env));
    return servePublicJson(request, key, payload);
  },

  async join(input: EventRead) {
    const { request, env } = input;
    const refused = await admitted(input);
    if (refused) return refused;
    const key = apiPublicCacheKey("GET", PUBLIC_API_PATHS.join, "");
    const hit = readApiPublicCache(key);
    if (hit) return cachedEntry(request, hit);
    // Database-free like the /join leaf: the handoff is env config only.
    return servePublicJson(request, key, serializeJoin(env));
  },

  // Static discovery document, database-free like robots.txt: no admission,
  // no session, unchanged bytes per APP_URL with a long edge TTL.
  async openApi({ request, env, headers }: EventRead) {
    const body = JSON.stringify(getOpenApiDocument(env.APP_URL));
    const etag = await etagFor(body, "SHA-1");
    headers.set("cache-control", "public, max-age=3600");
    headers.set("etag", etag);
    const robots = robotsTagFor(env.APP_URL, new URL(request.url).hostname);
    if (robots) headers.set("x-robots-tag", robots);
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    headers.set("content-type", "application/json");
    return new Response(body, { headers });
  },
};

export function registerPublicApiRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get(PUBLIC_API_PATHS.events, (c) => honoEventRead(c, publicApiHandlers.events));
  app.get(PUBLIC_API_PATHS.event, (c) =>
    honoEventRead(c, (input) => publicApiHandlers.event(input, () => c.req.param("key"))),
  );

  app.get(PUBLIC_API_PATHS.community, (c) => honoEventRead(c, publicApiHandlers.community));

  app.get(PUBLIC_API_PATHS.join, (c) => honoEventRead(c, publicApiHandlers.join));

  app.get(PUBLIC_API_PATHS.openApi, (c) => honoEventRead(c, publicApiHandlers.openApi));
}
