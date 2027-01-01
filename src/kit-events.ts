import { alertRequestError, exceptionClass } from "./alerts";
import type { Db } from "./db/index";
import type { Env, HeaderSession } from "./env";
import {
  ANON_EVENTS_TTL_MS,
  anonCacheGeneration,
  anonCacheSource,
  anonEventsKey,
  isAnonCacheEligible,
  readAnonCache,
  writeAnonCache,
} from "./events/anon-cache";
import {
  EVENTS_EDGE_EXPIRY,
  EVENTS_EDGE_FILL,
  isEventsEdgeRequest,
} from "./events/edge-cache-policy";
import {
  loadCalendarPageModel,
  resolveCalendarInput,
  type CalendarPageInput,
  type CalendarPageModel,
} from "./events/page-models.server";
import { getMemberHomeRsvps } from "./events/member-home-rsvps";
import { isTransient } from "./events/pages-calendar-row";
import { fetchPublicReadGuard } from "./events/routes-shared";
import type { DiscordEventsSource } from "./events/discord-transients-types";
import { catalogBuildEnabled } from "./games/routes";
import { inviteDestination } from "./invite";
import { isOwnRsvpStatus, type OwnRsvpStatus } from "./islands/contracts";
import { safeRequestId } from "./request-log";
import type { JoinResult } from "./return-journey";
import { canonicalUrl } from "./seo";

export type KitEventsGuard = (
  request: Request,
  env: Env,
  requestId?: unknown,
) => Promise<Response | null>;

export interface KitEventsSession {
  userId: string;
  username: string;
  member: boolean;
  moderator: boolean;
}

export interface EventsDispatchOverrides {
  guard?: KitEventsGuard;
  sessionFor?: (request: Request) => Promise<KitEventsSession | null>;
  journeyFor?: (request: Request) => Promise<JoinResult | null>;
  now?: number;
  requestId?: unknown;
}

const ISLAND_NAME = "events-calendar";
const TOO_LONG_MARKER = "x-two-events-too-long";
const CACHEABLE_MARKER = "x-two-events-cacheable";

function calendarInputOf(url: URL): CalendarPageInput {
  return resolveCalendarInput({
    q: url.searchParams.get("q"),
    game: url.searchParams.get("game"),
    view: url.searchParams.get("view"),
    past: url.searchParams.get("past"),
    page: url.searchParams.get("page"),
    event: url.searchParams.get("event"),
    month: url.searchParams.get("month"),
  });
}

function rewriteTooLong(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete(TOO_LONG_MARKER);
  headers.delete(CACHEABLE_MARKER);
  return new Response(response.body, {
    status: 422,
    statusText: response.statusText,
    headers,
  });
}

export async function dispatchEventsRequest(
  request: Request,
  env: Env,
  resolve: () => Promise<Response>,
  overrides: EventsDispatchOverrides = {},
): Promise<Response> {
  const {
    guard = fetchPublicReadGuard,
    sessionFor = async () => null,
    journeyFor = async () => null,
    now = Date.now(),
    requestId,
  } = overrides;
  const url = new URL(request.url);
  const input = calendarInputOf(url);
  if (input.queryTooLong) return rewriteTooLong(await resolve());

  const limited = await guard(request, env, requestId);
  if (limited) return limited;

  // Kit data requests run admission and load but cannot reuse HTML.
  const htmlRequest = url.pathname === "/events";
  const island = request.headers.get("x-two-island") === ISLAND_NAME;
  const edgeDocument =
    request.headers.get(EVENTS_EDGE_FILL) === "1" && isEventsEdgeRequest(request, env.APP_URL);
  const session = request.headers.has("cookie") ? null : await sessionFor(request);
  const flashed = island ? null : await journeyFor(request);
  const eligible =
    htmlRequest &&
    !request.headers.has("authorization") &&
    isAnonCacheEligible({
      method: request.method,
      hasCookie: request.headers.has("cookie"),
      hasSession: session !== null,
      searching: input.searching,
      flashed: flashed !== null,
    });
  const source = eligible ? anonCacheSource(env) : null;
  let key: string | null = null;
  if (source) {
    let pathAndSearch = "/events";
    try {
      pathAndSearch = url.pathname + url.search;
    } catch {
      pathAndSearch = "/events";
    }
    key = `${anonEventsKey(request.method, pathAndSearch, island)} renderer=kit`;
    const hit = readAnonCache(key, source, now);
    if (hit) {
      const headers = new Headers({ "cache-control": hit.cacheControl });
      headers.set(
        "cache-control",
        hit.cacheControl.replace(/max-age=\d+/, `max-age=${hit.maxAgeSeconds}`),
      );
      // The entry stores no content type and a string body defaults to
      // text/plain. Set HTML explicitly on cache hits.
      headers.set("content-type", "text/html; charset=UTF-8");
      if (hit.vary) headers.set("vary", hit.vary);
      if (edgeDocument) headers.set(EVENTS_EDGE_EXPIRY, String(hit.expiresAt));
      return new Response(hit.body, { status: hit.status, headers });
    }
  }

  const generation = source ? anonCacheGeneration() : 0;
  const response = await resolve();
  if (response.headers.get(TOO_LONG_MARKER) === "true") return rewriteTooLong(response);
  const cacheable = response.headers.get(CACHEABLE_MARKER) === "true";
  const headers = new Headers(response.headers);
  headers.delete(CACHEABLE_MARKER);
  headers.delete(EVENTS_EDGE_EXPIRY);
  const cleanResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  if (
    source &&
    key &&
    cacheable &&
    cleanResponse.status === 200 &&
    !cleanResponse.headers.has("set-cookie")
  ) {
    const body = await cleanResponse.clone().text();
    if (anonCacheGeneration() === generation) {
      writeAnonCache(
        key,
        source,
        {
          status: cleanResponse.status,
          cacheControl: cleanResponse.headers.get("cache-control") ?? "public, max-age=60",
          vary: cleanResponse.headers.get("vary"),
          body,
        },
        ANON_EVENTS_TTL_MS,
        now,
      );
      if (edgeDocument)
        cleanResponse.headers.set(EVENTS_EDGE_EXPIRY, String(now + ANON_EVENTS_TTL_MS));
    }
  }

  return cleanResponse;
}

export function eventsUnavailable(): Error & { status: number } {
  return Object.assign(new Error("Events temporarily unavailable"), { status: 503 });
}

function reportEventsLoadFailure(
  err: unknown,
  setHeaders: (headers: Record<string, string>) => void,
  vary: string,
  requestId: string | undefined,
  method: string,
): never {
  const headers = { "cache-control": "private, no-store", vary };
  if (typeof (err as { status?: unknown })?.status === "number") {
    setHeaders(headers);
    throw err;
  }
  alertRequestError(err, { method, route: "/events", requestId });
  setHeaders(headers);
  throw eventsUnavailable();
}

export type KitEventsModelFor = (args: {
  db: Db;
  input: CalendarPageInput;
  includeDrafts: boolean;
  linkCatalogGame: boolean;
  discord: DiscordEventsSource;
  now: Date;
  requestId?: string;
}) => Promise<CalendarPageModel>;

export interface KitEventsLoadArgs {
  env: Env;
  url: URL;
  method: string;
  island: boolean;
  request: Request;
  setHeaders: (headers: Record<string, string>) => void;
  deleteJoinCookie: () => void;
  dbForFn: (c: { env: Env }) => Promise<Db | null>;
  sessionForFn: (request: Request) => Promise<KitEventsSession | null>;
  journeyForFn: (request: Request) => Promise<JoinResult | null>;
  modelForFn?: KitEventsModelFor;
  discordForFn: (env: Env) => DiscordEventsSource;
  now?: Date;
  requestId?: string;
}

export interface KitEventsLoadData extends CalendarPageModel {
  now: Date;
  member: boolean;
  moderator: boolean;
  session: HeaderSession | null;
  inviteUrl: string;
  appUrl: string;
  canonical: string;
  loginReturnTo: string;
  joinResult: JoinResult | null;
  /** The member's own answers by event key. Absent when nobody asked or the read failed. */
  ownRsvps?: ReadonlyMap<string, OwnRsvpStatus>;
  queryTooLong: false;
}

/** The schedule still serves without these, so a failed read hides the RSVP column. */
async function ownRsvpsFor(
  db: Db,
  userId: string,
  rows: CalendarPageModel["upcoming"],
  requestId: string | undefined,
): Promise<KitEventsLoadData["ownRsvps"]> {
  try {
    const keys = rows.flatMap((row) => (isTransient(row) ? [] : [row.eventKey]));
    const answers = await getMemberHomeRsvps(db, userId, keys);
    const own = new Map<string, OwnRsvpStatus>();
    for (const [key, { status }] of answers) if (isOwnRsvpStatus(status)) own.set(key, status);
    return own;
  } catch (err) {
    console.warn("Own RSVPs unavailable; serving the schedule without them.", {
      request_id: safeRequestId(requestId),
      exception: exceptionClass(err),
    });
    return undefined;
  }
}

export async function loadEventsPage(
  args: KitEventsLoadArgs,
): Promise<KitEventsLoadData | { queryTooLong: true; appUrl: string }> {
  const {
    env,
    url,
    method,
    island,
    request,
    setHeaders,
    deleteJoinCookie,
    dbForFn,
    sessionForFn,
    journeyForFn,
    modelForFn = loadCalendarPageModel,
    discordForFn,
    now = new Date(),
    requestId,
  } = args;
  const vary = "Cookie, X-Two-Island";
  const input = calendarInputOf(url);
  if (input.queryTooLong) {
    setHeaders({
      "cache-control": "no-store, private",
      vary,
      [TOO_LONG_MARKER]: "true",
    });
    return { queryTooLong: true as const, appUrl: env.APP_URL };
  }

  let db: Db | null;
  try {
    db = await dbForFn({ env });
  } catch (err) {
    reportEventsLoadFailure(err, setHeaders, vary, requestId, method);
  }
  if (!db) {
    setHeaders({ "cache-control": "private, no-store", vary });
    throw eventsUnavailable();
  }

  let session: KitEventsSession | null;
  try {
    session = await sessionForFn(request);
  } catch {
    session = null;
  }
  let joinResult: JoinResult | null = null;
  if (!island) {
    try {
      joinResult = await journeyForFn(request);
    } catch {
      joinResult = null;
    }
  }
  const hasPendingJoinResult = joinResult !== null;
  if (method !== "GET") joinResult = null;

  let model: CalendarPageModel;
  try {
    model = await modelForFn({
      db,
      input,
      includeDrafts: session?.moderator ?? false,
      linkCatalogGame: catalogBuildEnabled() && env.IGDB_GAMES_ENABLED === "true",
      discord: discordForFn(env),
      now,
      requestId,
    });
  } catch (err) {
    reportEventsLoadFailure(err, setHeaders, vary, requestId, method);
  }

  const ownRsvps =
    session?.member && model.state.view === "list"
      ? await ownRsvpsFor(db, session.userId, model.upcoming, requestId)
      : undefined;

  if (joinResult && method === "GET") deleteJoinCookie();

  const cacheControl =
    session || input.searching || hasPendingJoinResult ? "private, no-store" : "public, max-age=60";
  const headers: Record<string, string> = {
    "cache-control": cacheControl,
    vary,
    [CACHEABLE_MARKER]: String(cacheControl.startsWith("public")),
  };
  if (model.robots !== undefined) headers["x-robots-tag"] = model.robots;
  setHeaders(headers);

  return {
    ...model,
    now,
    member: session?.member ?? false,
    moderator: session?.moderator ?? false,
    session: session ? { username: session.username, member: session.member } : null,
    inviteUrl: inviteDestination(env.DISCORD_INVITE_URL),
    appUrl: env.APP_URL,
    canonical: canonicalUrl(env.APP_URL, "/events"),
    loginReturnTo: url.pathname + url.search,
    joinResult,
    ownRsvps,
    queryTooLong: false,
  };
}
