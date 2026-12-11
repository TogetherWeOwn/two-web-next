// Framework-neutral, server-only page models for public event pages.
import { and, eq, isNotNull } from "drizzle-orm";
import { games as catalogGames } from "../db/catalog-schema";
import type { Db } from "../db/index";
import { gameSlugFromPath } from "../games/routes";
import type { CalendarPhaseRecorder } from "../request-log";
import {
  calendarEmptyState,
  calendarGridRange,
  dedupeTransients,
  eventSearchLogEntry,
  EVENTS_UPCOMING_PAGE_SIZE,
  mergeCalendarRows,
  parseCalendarMonth,
  resolveGameFilter,
  type CalendarState,
  type DiscordTransient,
} from "../islands/contracts";
import {
  calendarZone,
  currentCalendarMonth,
  wallDateIso,
  wallDayStart,
  wallMonth,
} from "./date-format";
import type { DiscordEventsSource } from "./discord-transients-types";
import {
  listCalendarPast,
  listPublishedGames,
  listUpcoming,
  listUpcomingForMonth,
  normalizeUpcomingPage,
  persistedDiscordIds,
  rankUpcoming,
  type PublicEvent,
} from "./reads";
import { MAX_QUERY_LENGTH, matchQuery, recordSearch } from "./search-log";

export interface CalendarPageInput {
  q: string;
  /** Raw `game` facet input; the effective game resolves against the distinct
   * published list at read time (blank/unknown degrades to unfiltered). */
  game: string;
  searching: boolean;
  view: "list" | "calendar";
  past: boolean;
  page: number;
  jumpKey: string;
  /** NUL-stripped `?event=` was present, even when overlong and unusable for lookup. */
  jumpRequested: boolean;
  month: string | null;
  queryTooLong: boolean;
}

/** Normalize bounded URL state before a framework-specific route loads data. */
export function resolveCalendarInput(input: {
  q?: string | null;
  game?: string | null;
  view?: string | null;
  past?: string | null;
  page?: string | null;
  event?: string | null;
  month?: string | null;
}): CalendarPageInput {
  const rawQuery = input.q ?? "";
  const queryTooLong = [...rawQuery].length > MAX_QUERY_LENGTH;
  // The screen and SQL must agree that a NUL-only query is not a search.
  const q = rawQuery.replaceAll(String.fromCharCode(0), "");
  const searching = !queryTooLong && matchQuery(q) !== null;
  const view = searching ? "list" : input.view === "calendar" ? "calendar" : "list";
  const parsedPage = Number.parseInt(input.page ?? "1", 10);
  const rawJumpKey = (input.event ?? "").replaceAll(String.fromCharCode(0), "");

  return {
    q: searching ? q : "",
    game: input.game ?? "",
    searching,
    view,
    past: input.past === "1",
    page: normalizeUpcomingPage(parsedPage),
    jumpKey: rawJumpKey !== "" && rawJumpKey.length <= 64 ? rawJumpKey : "",
    jumpRequested: rawJumpKey !== "",
    month: input.month ?? null,
    queryTooLong,
  };
}

export interface CalendarPageModel {
  state: CalendarState;
  upcoming: (PublicEvent | DiscordTransient)[];
  past: PublicEvent[];
  pastMayBeTruncated?: boolean;
  monthReadMayBeIncomplete?: boolean;
  zone: string;
  totalPages: number;
  emptyState: ReturnType<typeof calendarEmptyState>;
  robots?: string;
  discordFailed: boolean;
  /** Persisted Discord success epoch (ms), or 0 for a known cold failure. */
  discordSnapshotAt?: number | null;
  /** Distinct published games backing the facet select (one bounded read). */
  games: string[];
  /** Effective facet: the canonical stored game, or null when unfiltered. */
  gameFilter: string | null;
  gameCatalogHref?: string;
}

async function selectedGameCatalogHref(db: Db, game: string): Promise<string | undefined> {
  try {
    const matches = await db
      .select({ slug: catalogGames.slug })
      .from(catalogGames)
      .where(
        and(
          eq(catalogGames.name, game),
          eq(catalogGames.allowlisted, true),
          isNotNull(catalogGames.fetchedAt),
        ),
      )
      .limit(2);
    const [match] = matches;
    if (!match || matches.length !== 1) return;
    const href = `/games/${match.slug}`;
    return gameSlugFromPath(href) ? href : undefined;
  } catch {
    // The catalog link is optional even when the calendar's own reads succeed.
    return undefined;
  }
}

/**
 * Load the public calendar projection from the shared Drizzle/domain reads.
 * The framework adapter owns admission, DB acquisition, session and response
 * caching; this model owns only normalized public page data and its fallbacks.
 */
export async function loadCalendarPageModel(args: {
  db: Db;
  input: CalendarPageInput;
  includeDrafts: boolean;
  discord: DiscordEventsSource;
  linkCatalogGame?: boolean;
  now?: Date;
  /** Correlation id for the `event_search` line and the demand-record warn; omitted when absent or invalid. */
  requestId?: string | null;
  /** Optional request-local diagnostics; framework callers outside staging omit it. */
  phases?: CalendarPhaseRecorder;
}): Promise<CalendarPageModel> {
  const { db, input, includeDrafts, discord, requestId, phases } = args;
  const now = args.now ?? new Date();
  const { q, game: rawGame, searching, view, past, page, jumpKey, jumpRequested } = input;
  const match = matchQuery(q);

  // Only the web DB reads depend on the game list. Keep their whole pipeline
  // parallel with Discord, so a pending snapshot never delays the list reads.
  // The Discord dedupe must not read an older snapshot than the canonical rows
  // it dedupes against: an id persisted between the reads would render twice.
  // List page one issues its rows synchronously inside `listUpcoming`, so the
  // lookup may queue right behind them in the same read group. Every other path
  // (later pages, and the grid, whose month rows are read later) releases it
  // only after the canonical reads succeed. A lookup not yet issued when the
  // canonical reads fail is skipped, even after an early release.
  let releaseDedupe!: () => void;
  const dedupeReleased = new Promise<void>((resolve) => {
    releaseDedupe = resolve;
  });
  let canonicalFailed = false;
  const canonicalRead = async () => {
    try {
      return await canonicalReads();
    } catch (err) {
      canonicalFailed = true;
      throw err;
    } finally {
      releaseDedupe();
    }
  };
  const canonicalReads = async () => {
    // A blank game input resolves to no filter whatever the list holds, so the
    // facet read runs beside the page reads instead of ahead of them: one
    // fewer sequential database round trip on the plain `/events` render.
    const gamesRead = listPublishedGames(db);
    // Observed here so a rank-jump failure cannot leave it unhandled; the
    // Promise.all below still rejects with it.
    gamesRead.catch(() => undefined);
    const gameResolved = (rawGame ?? "").trim() === "" ? null : await gamesRead;
    const gameFilter = resolveGameFilter(gameResolved ?? [], rawGame);
    const opts = { includeDrafts, search: match, game: gameFilter };

    // Grid day-jumps resolve the list page holding the card, even past page one.
    let listPage = view === "calendar" ? 1 : page;
    if (view === "list" && jumpKey !== "") {
      const rank = await rankUpcoming(db, jumpKey, now, opts);
      if (rank !== null) listPage = Math.floor(rank / EVENTS_UPCOMING_PAGE_SIZE) + 1;
    }

    // Independent reads start together like the homepage (perf(home) #856).
    const upcomingRead = listUpcoming(db, now, opts, listPage);
    if (view === "list" && listPage === 1) releaseDedupe();
    const [games, upcomingPage, localPast] = await Promise.all([
      gamesRead,
      upcomingRead,
      listCalendarPast(db, now, opts),
    ]);
    return { games, gameFilter, opts, listPage, upcomingPage, localPast };
  };
  const discordRead = async () => {
    const rows = await (phases
      ? phases.measure("discord_snapshot", () => discord.upcoming(now))
      : discord.upcoming(now));
    // On list page one the lookup joins the read group the page reads are
    // still queued for, instead of opening its own round trip after them. When
    // the canonical reads failed the model rejects, so the lookup never starts.
    await dedupeReleased;
    if (canonicalFailed) return { discordRows: rows, persistedIds: new Set<string>() };
    const persisted = async () =>
      persistedDiscordIds(
        db,
        rows.map((row) => row.discordId),
      );
    return {
      discordRows: rows,
      persistedIds: await (phases ? phases.measure("discord_dedupe", persisted) : persisted()),
    };
  };
  const [
    { games, gameFilter, opts, listPage, upcomingPage, localPast },
    { discordRows, persistedIds },
  ] = await Promise.all([
    phases ? phases.measure("canonical_read", canonicalRead) : canonicalRead(),
    discordRead(),
  ]);
  const { rows: pageRows, totalPages, total: totalUpcoming } = upcomingPage;
  const term = (match ?? "").toLowerCase();
  // Discord transients carry no game, so they cannot match the facet — while
  // one is active they drop out instead of breaking its promise.
  const transients = (
    gameFilter === null ? dedupeTransients(discordRows, persistedIds) : []
  ).filter(
    (row) =>
      (row.endsAt === null || row.endsAt >= now) &&
      (term === "" ||
        row.title.toLowerCase().includes(term) ||
        (row.description ?? "").toLowerCase().includes(term)),
  );
  const discordFailed = discord.lastReadFailed();
  const discordSnapshotAt = discord.lastReadSnapshotAt?.();

  const probe = mergeCalendarRows(
    pageRows,
    view !== "list" || listPage === 1 || totalUpcoming === 0 ? transients : [],
  );
  const probeZone = calendarZone([
    ...pageRows.map((event) => event.timezone),
    ...localPast.map((event) => event.timezone),
  ]);
  const firstProbe = probe[0];
  const fallbackMonth =
    parseCalendarMonth(
      firstProbe
        ? wallMonth(
            firstProbe.startsAt,
            "discordId" in firstProbe ? probeZone : firstProbe.timezone,
          )
        : null,
    ) ?? currentCalendarMonth(now);

  let upcoming = probe;
  let zone = probeZone;
  let monthReadMayBeIncomplete = false;
  const month = parseCalendarMonth(input.month) ?? fallbackMonth;
  if (view === "calendar") {
    const monthRows = await listUpcomingForMonth(db, month, now, opts);
    monthReadMayBeIncomplete =
      monthRows.mayBeTruncated === true ||
      monthRows.discardedMayOverlapMonth === true ||
      localPast.discardedStartMonths?.has(month) === true;
    zone = calendarZone([
      ...monthRows.map((event) => event.timezone),
      ...localPast.map((event) => event.timezone),
    ]);
    const grid = calendarGridRange(month) ?? { first: month, last: month };
    const gridFirst = wallDayStart(grid.first);
    const gridLast = wallDayStart(grid.last);
    upcoming = mergeCalendarRows(
      monthRows,
      transients.filter((row) => {
        const day = wallDayStart(wallDateIso(row.startsAt, zone));
        return day >= gridFirst && day <= gridLast;
      }),
    );
  }

  const state = { view, month, q, game: rawGame, past, page: listPage };
  // An overlong `?event=` never resolves, but it is still a jump URL — not an
  // indexable copy of page one — so the robots decision sees the request flag.
  const robots = searching || state.page > 1 || jumpRequested ? "noindex, follow" : undefined;
  const emptyState = calendarEmptyState({
    // A recognized game narrows the empty claim, not text-search demand below.
    searching: searching || gameFilter !== null,
    upcomingEmpty: totalUpcoming === 0 && transients.length === 0,
    pastEmpty: localPast.length === 0 && !localPast.hadDiscardedRows,
    readFailed: discordFailed,
  });

  // An incomplete read must never manufacture demand evidence: while the
  // Discord source reports failure, the count is partial and a zero is not a
  // definitive no-match, so neither the search-demand record nor the
  // event_search result log is written. Recovery records normally.
  if (searching && listPage === 1 && !discordFailed) {
    const totalMatches = totalUpcoming + transients.length + localPast.length;
    await recordSearch(db, q, totalMatches, undefined, requestId);
    const entry = eventSearchLogEntry(match ?? "", totalMatches, requestId);
    if (entry) {
      try {
        console.info("event_search", entry);
      } catch {
        /* a down logger is an unrecorded search, never a broken page */
      }
    }
  }

  // Keep the optional catalog read outside the calendar's grouped reads.
  const gameCatalogHref =
    args.linkCatalogGame && gameFilter !== null
      ? await selectedGameCatalogHref(db, gameFilter)
      : undefined;

  return {
    state,
    upcoming,
    past: localPast,
    pastMayBeTruncated: localPast.mayBeTruncated,
    monthReadMayBeIncomplete,
    zone,
    totalPages,
    emptyState,
    robots,
    discordFailed,
    ...(discordSnapshotAt === undefined ? {} : { discordSnapshotAt }),
    games,
    gameFilter,
    ...(gameCatalogHref === undefined ? {} : { gameCatalogHref }),
  };
}
