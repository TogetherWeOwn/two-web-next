import { dbFor } from "../admin/db";
import { alertRequestError } from "../alerts";
import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { clampOutageRetryAfter } from "../error-responses";
import { canonicalEventKey, eventKeyAllowed } from "../events/keys";
import { getPublicEvent, listFeed } from "../events/reads";
import { checkPublicReadBudget } from "../events/routes-shared";
import { EVENT_MARKDOWN_PATH, EVENTS_MARKDOWN_PATH } from "./kit-event-markdown-routes";
import { FEED_MD_CACHE, MARKDOWN_MIME, mdEvent, mdEventGone, mdEvents, type MdEvent } from "./md";
import { markdownOk } from "./response";

const NOINDEX = "noindex, nofollow";

function mdError(body: string, status: 403 | 404 | 410 | 500 | 503): Response {
  const headers = new Headers({
    "cache-control": status === 410 ? "private, no-store" : "no-store, private",
    "content-type": MARKDOWN_MIME,
  });
  if (status < 500) headers.set("x-robots-tag", NOINDEX);
  return new Response(body, { status, headers });
}

/** Query and serializer faults use the route's Markdown envelope. */
async function mdRead<T>(
  request: Request,
  route: string,
  requestId: string | undefined,
  run: () => Promise<T>,
): Promise<T | Response> {
  try {
    return await run();
  } catch (err) {
    if (isDatabaseUnavailable(err)) return mdError("Events temporarily unavailable", 503);
    alertRequestError(err, { method: request.method, route, requestId });
    return mdError("Events temporarily unavailable. Try again shortly.", 500);
  }
}

const toMdEvent = (e: {
  eventKey: string;
  title: string;
  game: string | null;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  location: string | null;
  capacity: number | null;
  status: string;
  goingCount?: number | null;
  goingOccupancy?: number | null;
  /** Carried through to MdEvent; the detail builder renders the section. */
  accessibilityNotes?: string | null;
  organizer_name?: string | null;
  join_url?: string | null;
  join_instructions?: string | null;
}): MdEvent => ({
  ...e,
  goingCount: e.goingCount ?? null,
  // Feed rows carry no counts, so the full signal stays off there; the
  // detail row carries both aggregates from withGoing.
  goingOccupancy: e.goingOccupancy ?? null,
  // The collection filters in SQL and the detail handler refuses drafts
  // and renders cancellations separately.
  status: e.status as MdEvent["status"],
});

async function collection(request: Request, env: Env, requestId: string | undefined) {
  const db = await dbFor({ env });
  if (!db) return mdError("Events temporarily unavailable", 503);
  const built = await mdRead(request, EVENTS_MARKDOWN_PATH, requestId, async () =>
    mdEvents(env.APP_URL, (await listFeed(db, ["published"])).map(toMdEvent)),
  );
  return built instanceof Response ? built : markdownOk(request, env.APP_URL, built, FEED_MD_CACHE);
}

async function detail(request: Request, env: Env, requestId: string | undefined, key: string) {
  const canonical = canonicalEventKey(key);
  if (canonical && canonical !== key) {
    const search = new URL(request.url).search;
    return new Response(null, {
      status: 301,
      headers: { location: `/e/${encodeURIComponent(canonical)}.md${search}` },
    });
  }
  if (!eventKeyAllowed(key, env.APP_URL)) return mdError("Not found", 404);
  const db = await dbFor({ env });
  if (!db) return mdError("Events temporarily unavailable", 503);
  const e = await mdRead(request, EVENT_MARKDOWN_PATH, requestId, () => getPublicEvent(db, key));
  if (e instanceof Response) return e;
  if (!e) return mdError("Not found", 404);
  if (e.status === "draft") return mdError("Forbidden", 403);
  if (e.status === "cancelled") {
    const gone = await mdRead(request, EVENT_MARKDOWN_PATH, requestId, async () =>
      mdEventGone(env.APP_URL, e),
    );
    return gone instanceof Response ? gone : mdError(gone, 410);
  }
  const robots = e.status === "past" ? NOINDEX : undefined;
  const built = await mdRead(request, EVENT_MARKDOWN_PATH, requestId, async () =>
    mdEvent(env.APP_URL, toMdEvent(e)),
  );
  return built instanceof Response
    ? built
    : markdownOk(request, env.APP_URL, built, FEED_MD_CACHE, robots);
}

// Both owners charge the shared budget before looking at the key or validator.
export async function readEventMarkdown(
  request: Request,
  env: Env,
  requestId: string | undefined,
  keyFor?: () => string,
): Promise<Response> {
  const verdict = await checkPublicReadBudget(request, env);
  let response: Response;
  if (verdict.limited) {
    response = new Response("Too many requests", {
      status: 429,
      headers: {
        "cache-control": "no-store, private",
        "content-type": "text/plain; charset=UTF-8",
        "retry-after": String(clampOutageRetryAfter(verdict.retryAfter)),
        vary: "Accept",
      },
    });
  } else {
    response = keyFor
      ? await detail(request, env, requestId, keyFor())
      : await collection(request, env, requestId);
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
