import { captureRequest, renderDate } from "../render-clock";
import { dbFor } from "../admin/db";
import { isDatabaseUnavailable } from "../db/errors";
import { databaseUnavailable } from "../errors";
import { inviteDestination } from "../invite";
import { takeJoinResult, readJoinResult } from "../return-journey";
import { loadCalendarPageModel, resolveCalendarInput } from "./page-models.server";
import {
  ANON_EVENTS_TTL_MS,
  ANON_PAST_TTL_MS,
  anonCacheGeneration,
  anonCacheSource,
  anonEventsKey,
  anonPastKey,
  isAnonCacheEligible,
  readAnonCache,
  writeAnonCache,
} from "./anon-cache";
import { discordEventsSource } from "./discord-transients";
import { listPast, normalizePastPage } from "./reads";
import { matchQuery } from "./search-log";
import { EventsCalendarPage, EventsSearchTooLongPage, PastEventsPage } from "./pages";
import { eventsUnavailable, publicReadGuard, type App, type SessionReader } from "./routes-shared";

export function registerCalendarRoutes(
  app: App,
  readSession: SessionReader,
  readFragmentSession: SessionReader,
): void {
  app.get("/events", async (c) => {
    const input = resolveCalendarInput({
      q: c.req.query("q"),
      game: c.req.query("game"),
      view: c.req.query("view"),
      past: c.req.query("past"),
      page: c.req.query("page"),
      event: c.req.query("event"),
      month: c.req.query("month"),
    });
    if (input.queryTooLong) {
      c.header("cache-control", "no-store, private");
      return c.html(<EventsSearchTooLongPage appUrl={c.env.APP_URL} />, 422);
    }
    let phases = c.get("calendarPhaseRecorder");
    const limited = await (phases
      ? phases.measure("public_read_guard", () => publicReadGuard(c))
      : publicReadGuard(c));
    if (limited) return limited;
    const db = await dbFor(c);
    if (!db) {
      return c.req.header("x-two-island") === "events-calendar"
        ? eventsUnavailable(c)
        : databaseUnavailable(c);
    }
    let session;
    try {
      session = await (c.req.header("x-two-island") === "events-calendar"
        ? readFragmentSession(c)
        : readSession(c));
    } catch (err) {
      if (err instanceof Error && err.name !== "Error" && !isDatabaseUnavailable(err)) throw err;
      console.error("events calendar could not resolve the session; refusing.", {
        exception: err instanceof Error ? err.constructor.name : "unknown",
      });
      return databaseUnavailable(c);
    }
    if (session !== null) {
      phases = undefined;
      c.set("calendarPhaseRecorder", undefined);
    }
    const now = new Date();

    const { searching } = input;
    const island = c.req.header("x-two-island") === "events-calendar";
    const flashed = island ? null : await readJoinResult(c);
    const anonEligible = isAnonCacheEligible({
      method: c.req.method,
      hasCookie: c.req.header("cookie") !== undefined,
      hasSession: session !== null,
      searching,
      flashed: flashed !== null,
    });
    const anonSource = anonEligible ? anonCacheSource(c.env) : null;
    let anonKey: string | null = null;
    if (anonSource) {
      let pathAndSearch = "";
      try {
        const u = new URL(c.req.url);
        pathAndSearch = u.pathname + u.search;
      } catch {
        pathAndSearch = "/events";
      }
      anonKey = anonEventsKey(c.req.method, pathAndSearch, island);
      const hit = readAnonCache(anonKey, anonSource);
      if (hit) {
        c.header(
          "cache-control",
          hit.cacheControl.replace(/max-age=\d+/, `max-age=${hit.maxAgeSeconds}`),
        );
        if (hit.vary) c.header("vary", hit.vary);
        return phases
          ? phases.measure("render_cache", () => c.html(hit.body, hit.status as 200))
          : c.html(hit.body, hit.status as 200);
      }
    }
    const anonGen = anonSource ? anonCacheGeneration() : 0;
    const loadModel = () =>
      loadCalendarPageModel({
        db,
        input,
        includeDrafts: session?.moderator ?? false,
        discord: discordEventsSource(c.env),
        now,
        requestId: c.get("requestId"),
        phases,
      });
    const model = await (phases ? phases.measure("calendar_model", loadModel) : loadModel());
    const {
      state,
      upcoming,
      past: localPast,
      pastMayBeTruncated,
      zone,
      totalPages,
      emptyState,
      robots,
      discordFailed,
      games,
      gameFilter,
    } = model;

    const joinResult = island ? null : await takeJoinResult(c);
    c.header(
      "cache-control",
      session || searching || joinResult ? "private, no-store" : "public, max-age=60",
    );
    if (robots !== undefined) c.header("x-robots-tag", "noindex, follow");
    c.header("vary", "Cookie, X-Two-Island");
    let loginReturnTo: string | null = null;
    try {
      const u = new URL(c.req.url);
      loginReturnTo = u.pathname + u.search;
    } catch {
      loginReturnTo = "/events";
    }
    const render = async () => {
      const response = await c.html(
        <EventsCalendarPage
          state={state}
          upcoming={upcoming}
          past={localPast}
          pastMayBeTruncated={pastMayBeTruncated}
          monthReadMayBeIncomplete={model.monthReadMayBeIncomplete}
          zone={zone}
          now={now}
          totalPages={totalPages}
          emptyState={emptyState}
          robots={robots}
          discordFailed={discordFailed}
          discordSnapshotAt={model.discordSnapshotAt}
          games={games}
          gameFilter={gameFilter}
          member={session?.member ?? false}
          session={session}
          inviteUrl={inviteDestination(c.env.DISCORD_INVITE_URL)}
          appUrl={c.env.APP_URL}
          loginReturnTo={loginReturnTo}
          joinResult={joinResult}
          markdownAlternate="/events.md"
        />,
      );
      if (anonSource && anonKey && response.status === 200) {
        const cacheControl = response.headers.get("cache-control");
        if (cacheControl?.startsWith("public")) {
          const body = await response.clone().text();
          if (anonCacheGeneration() === anonGen) {
            writeAnonCache(
              anonKey,
              anonSource,
              {
                status: 200,
                cacheControl,
                vary: response.headers.get("vary"),
                body,
              },
              ANON_EVENTS_TTL_MS,
            );
          }
        }
      }
      return response;
    };
    return phases ? phases.measure("render_cache", render) : render();
  });

  app.get("/events/past", async (c) => {
    const input = resolveCalendarInput({ q: c.req.query("q") });
    if (input.queryTooLong) {
      c.header("cache-control", "no-store, private");
      return c.html(<EventsSearchTooLongPage appUrl={c.env.APP_URL} archive />, 422);
    }
    const q = matchQuery(input.q);
    const limited = await publicReadGuard(c);
    if (limited) return limited;
    const db = await dbFor(c);
    if (!db) {
      return c.req.header("x-two-island") === "past-events"
        ? eventsUnavailable(c)
        : databaseUnavailable(c);
    }
    const page = normalizePastPage(Number.parseInt(c.req.query("page") ?? "1", 10));
    const pastEligible =
      !(
        typeof __TWO_LOCAL_CAPTURE__ !== "undefined" &&
        __TWO_LOCAL_CAPTURE__ === true &&
        captureRequest(c.req.raw, c.env)
      ) &&
      isAnonCacheEligible({
        method: c.req.method,
        hasCookie: c.req.header("cookie") !== undefined,
        hasSession: false,
        searching: input.searching,
        flashed: false,
      });
    const pastSource = pastEligible ? anonCacheSource(c.env) : null;
    const pastKey = pastEligible ? anonPastKey(c.req.method, page) : null;
    if (pastSource && pastKey) {
      const hit = readAnonCache(pastKey, pastSource);
      if (hit) {
        c.header(
          "cache-control",
          hit.cacheControl.replace(/max-age=\d+/, `max-age=${hit.maxAgeSeconds}`),
        );
        if (hit.vary) c.header("vary", hit.vary);
        return c.html(hit.body, hit.status as 200);
      }
    }
    const pastGen = pastSource ? anonCacheGeneration() : 0;
    const { rows, hasMore, totalPages } = await listPast(
      db,
      page,
      typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true
        ? renderDate(c.req.raw, c.env)
        : new Date(),
      q,
    );
    c.header("cache-control", input.searching ? "private, no-store" : "public, max-age=300");
    if (!input.searching) c.header("vary", "Cookie");
    const pastResponse = await c.html(
      <PastEventsPage
        rows={rows}
        page={page}
        hasMore={hasMore}
        totalPages={totalPages}
        appUrl={c.env.APP_URL}
        q={q ?? ""}
      />,
    );
    if (pastSource && pastKey && pastResponse.status === 200 && rows.length > 0) {
      const body = await pastResponse.clone().text();
      if (anonCacheGeneration() === pastGen) {
        writeAnonCache(
          pastKey,
          pastSource,
          {
            status: 200,
            cacheControl: pastResponse.headers.get("cache-control") ?? "public, max-age=300",
            vary: pastResponse.headers.get("vary"),
            body,
          },
          ANON_PAST_TTL_MS,
        );
      }
    }
    return pastResponse;
  });
}
