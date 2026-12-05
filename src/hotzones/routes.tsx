// Hot-zone Hono routes.
//
// GET /hotzones (index, links all 3 signals) + GET /hotzones/:signal for
// joins|voice|games exactly; unknown segments 404, never a grid. `?season=`
// uses the shared pure date-window grammar; anything else answers 400 before
// any aggregation (also on signal views). Same aggregate reads the Kit load
// functions call, per web/src/routes/events/past/ precedent.
import { dbFor } from "../admin/db";
import { publicReadGuard, type App, type Ctx } from "../events/routes-shared";
import { HotzoneSignalPage, HotzonesIndexPage } from "./pages";
import { isHotzoneSignal, joinsRetentionNote, loadJoinsGrid, priorGrid } from "./aggregates";
import { recordBoardView } from "./board-log";
import { observeHotzonesRead } from "./read-observation";
import { refuseHotzone } from "./refusal";
import { parseSeasonParam, seasonLabel } from "./season";

async function renderIndex(c: Ctx) {
  const raw = c.req.query("season");
  const window = parseSeasonParam(raw ?? null);
  if (!window) return refuseHotzone(c, 400);
  const limited = await publicReadGuard(c);
  if (limited) return limited;
  const label = window.kind === "all" ? "all" : window.label;
  const { joins, voice, games } = await observeHotzonesRead(async (measure) => {
    const db = await measure("db_handle", () => dbFor(c));
    const joins = await measure("joins_grid", () => loadJoinsGrid(db, window));
    const voice = priorGrid("voice");
    const games = priorGrid("games");
    // Anonymous view log (fail-open, never blocks the board).
    if (db) {
      await measure("board_view", () =>
        recordBoardView(
          db,
          {
            boardKey: "hotzones",
            scope: "overall",
            season: label,
            resultCount: joins.total,
          },
          undefined,
          c.get("requestId"),
        ).catch(() => {}),
      );
    }
    return { joins, voice, games };
  });
  c.header("cache-control", "public, max-age=300");
  c.header("vary", "Cookie");
  return c.html(
    <HotzonesIndexPage
      appUrl={c.env.APP_URL}
      season={label}
      joins={joins.cells}
      joinsTotal={joins.total}
      eventCount={joins.eventCount}
      voice={voice.cells}
      games={games.cells}
      retentionNote={joinsRetentionNote(window)}
    />,
  );
}

async function renderSignal(c: Ctx) {
  const raw = c.req.query("season");
  const window = parseSeasonParam(raw ?? null);
  if (!window) return refuseHotzone(c, 400);
  const signal = c.req.param("signal") ?? "";
  if (!isHotzoneSignal(signal)) return refuseHotzone(c, 404);
  const limited = await publicReadGuard(c);
  if (limited) return limited;
  const label = window.kind === "all" ? "all" : window.label;
  void seasonLabel(raw ?? null);
  const db = await dbFor(c);
  if (signal === "joins") {
    const joins = await loadJoinsGrid(db, window);
    if (db) {
      await recordBoardView(
        db,
        {
          boardKey: "hotzones/joins",
          scope: "overall",
          season: label,
          resultCount: joins.total,
        },
        undefined,
        c.get("requestId"),
      ).catch(() => {});
    }
    c.header("cache-control", "public, max-age=300");
    c.header("vary", "Cookie");
    return c.html(
      <HotzoneSignalPage
        appUrl={c.env.APP_URL}
        signal={signal}
        season={label}
        cells={joins.cells}
        total={joins.total}
        eventCount={joins.eventCount}
        retentionNote={joinsRetentionNote(window)}
      />,
    );
  }
  const prior = priorGrid(signal);
  if (db) {
    await recordBoardView(
      db,
      {
        boardKey: `hotzones/${signal}`,
        scope: "overall",
        season: label,
        resultCount: prior.total,
      },
      undefined,
      c.get("requestId"),
    ).catch(() => {});
  }
  c.header("cache-control", "public, max-age=300");
  c.header("vary", "Cookie");
  return c.html(
    <HotzoneSignalPage
      appUrl={c.env.APP_URL}
      signal={signal}
      season={label}
      cells={prior.cells}
      total={prior.total}
    />,
  );
}

export function registerHotzoneRoutes(app: App): void {
  app.get("/hotzones", renderIndex);
  app.get("/hotzones/:signal", renderSignal);
}
