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
  game: string;
  searching: boolean;
  view: "list" | "calendar";
  past: boolean;
  page: number;
  jumpKey: string;
  jumpRequested: boolean;
  month: string | null;
  queryTooLong: boolean;
}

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
  games: string[];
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
  requestId?: string | null;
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
    const gamesRead = listPublishedGames(db);
    gamesRead.catch(() => undefined);
    const gameResolved = (rawGame ?? "").trim() === "" ? null : await gamesRead;
    const gameFilter = resolveGameFilter(gameResolved ?? [], rawGame);
    const opts = { includeDrafts, search: match, game: gameFilter };

    let listPage = view === "calendar" ? 1 : page;
    if (view === "list" && jumpKey !== "") {
      const rank = await rankUpcoming(db, jumpKey, now, opts);
      if (rank !== null) listPage = Math.floor(rank / EVENTS_UPCOMING_PAGE_SIZE) + 1;
    }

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
      } catch {}
    }
  }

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
