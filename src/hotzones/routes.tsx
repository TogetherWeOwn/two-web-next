import { dbFor } from "../admin/db";
import { publicReadGuard, type App, type Ctx } from "../events/routes-shared";
import { HotzoneSignalPage, HotzonesIndexPage } from "./pages";
import { isHotzoneSignal, joinsRetentionNote, loadJoinsGrid } from "./aggregates";
import { recordBoardView } from "./board-log";
import { observeHotzonesRead } from "./read-observation";
import { refuseHotzone } from "./refusal";
import { parseSeasonParam, seasonLabel } from "./season";
import { readVoiceHours } from "./voice";

async function renderIndex(c: Ctx) {
  const raw = c.req.query("season");
  const window = parseSeasonParam(raw ?? null);
  if (!window) return refuseHotzone(c, 400);
  const limited = await publicReadGuard(c);
  if (limited) return limited;
  const label = window.kind === "all" ? "all" : window.label;
  const { joins, voice } = await observeHotzonesRead(async (measure) => {
    const db = await measure("db_handle", () => dbFor(c));
    const [joins, voice] = await Promise.all([
      measure("joins_grid", () => loadJoinsGrid(db, window)),
      readVoiceHours(c.env),
    ]);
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
    return { joins, voice };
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
      voice={voice}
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
        season={label}
        data={{ signal, ...joins, retentionNote: joinsRetentionNote(window) }}
      />,
    );
  }
  const data = signal === "voice" ? { signal, voice: await readVoiceHours(c.env) } : { signal };
  if (db) {
    await recordBoardView(
      db,
      {
        boardKey: `hotzones/${signal}`,
        scope: "overall",
        season: label,
        resultCount: 0,
      },
      undefined,
      c.get("requestId"),
    ).catch(() => {});
  }
  c.header("cache-control", "public, max-age=300");
  c.header("vary", "Cookie");
  return c.html(<HotzoneSignalPage appUrl={c.env.APP_URL} season={label} data={data} />);
}

export function registerHotzoneRoutes(app: App): void {
  app.get("/hotzones", renderIndex);
  app.get("/hotzones/:signal", renderSignal);
}
