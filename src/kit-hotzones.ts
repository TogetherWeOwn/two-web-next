import type { Db } from "./db/index";
import type { Env } from "./env";
import { alertRequestError } from "./alerts";
import {
  isHotzoneSignal,
  joinsRetentionNote,
  loadJoinsGrid,
  type HeatGrid,
} from "./hotzones/aggregates";
import { recordBoardView } from "./hotzones/board-log";
import { observeHotzonesRead } from "./hotzones/read-observation";
import { parseSeasonParam, type SeasonWindow } from "./hotzones/season";
import { readVoiceHours, type VoiceHours } from "./hotzones/voice";
import { kitPublicReadGuard, type KitPublicReadGuard } from "./kit-past-events";

export type HotzonesGrid = { cells: HeatGrid; total: number; eventCount: number };
export type LoadJoinsGrid = (db: Db | null, window: SeasonWindow) => Promise<HotzonesGrid>;
export type RecordBoardView = (
  db: Db | null,
  opts: { boardKey: string; scope: string; season: string; resultCount: number },
  deadlineMs?: number,
  requestId?: unknown,
) => Promise<void>;

export interface HotzonesLoadArgs {
  env: Env;
  seasonParam: string | null;
  setHeaders: (headers: Record<string, string>) => void;
  dbForFn: (c: { env: Env }) => Promise<Db | null>;
  loadJoinsGridFn?: LoadJoinsGrid;
  readVoiceHoursFn?: typeof readVoiceHours;
  recordBoardViewFn?: RecordBoardView;
  requestId?: string | null;
}

function branded(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

const NO_STORE = "private, no-store";
const PUBLIC_HEADERS = { "cache-control": "public, max-age=300", vary: "Cookie" };

function noStoreHeaders(): Record<string, string> {
  return { "cache-control": NO_STORE };
}

export function hotzonesBadSeason(): Error & { status: number } {
  return branded("Unknown season", 400);
}

export function hotzoneSignalNotFound(): Error & { status: number } {
  return branded("Not found", 404);
}

export function hotzonesUnavailable(): Error & { status: number } {
  return branded("Hot zones temporarily unavailable", 503);
}

function seasonOrThrow(
  seasonParam: string | null,
  setHeaders: (headers: Record<string, string>) => void,
): { window: SeasonWindow; label: string } {
  const window = parseSeasonParam(seasonParam);
  if (!window) {
    setHeaders(noStoreHeaders());
    throw hotzonesBadSeason();
  }
  return { window, label: window.kind === "all" ? "all" : window.label };
}

function reportLoadFailure(err: unknown, args: HotzonesLoadArgs, route: string): never {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === "number") {
    args.setHeaders(noStoreHeaders());
    throw err;
  }
  alertRequestError(err, { method: "GET", route, requestId: args.requestId ?? undefined });
  args.setHeaders(noStoreHeaders());
  throw hotzonesUnavailable();
}

async function dbOrUnavailable(args: HotzonesLoadArgs, route: string): Promise<{ db: Db | null }> {
  try {
    return { db: await args.dbForFn({ env: args.env }) };
  } catch (err) {
    reportLoadFailure(err, args, route);
  }
}

async function joinsOrUnavailable(
  args: HotzonesLoadArgs,
  db: Db | null,
  window: SeasonWindow,
  route: string,
): Promise<HotzonesGrid> {
  try {
    return await (args.loadJoinsGridFn ?? loadJoinsGrid)(db, window);
  } catch (err) {
    reportLoadFailure(err, args, route);
  }
}

async function record(
  args: HotzonesLoadArgs,
  db: Db | null,
  opts: { boardKey: string; scope: string; season: string; resultCount: number },
): Promise<void> {
  await (args.recordBoardViewFn ?? recordBoardView)(db, opts, undefined, args.requestId).catch(
    () => {},
  );
}

// Exactly one setHeaders call per path: SvelteKit throws `header_already_set` on a
// double-set, so the binding must not set headers again on a throw.
export async function loadHotzonesIndexData(args: HotzonesLoadArgs): Promise<{
  season: string;
  joins: HotzonesGrid;
  voice: VoiceHours;
  retentionNote: string | null;
  appUrl: string;
}> {
  const { window, label } = seasonOrThrow(args.seasonParam, args.setHeaders);
  const { joins, voice } = await observeHotzonesRead(async (measure) => {
    const { db } = await measure("db_handle", () => dbOrUnavailable(args, "/hotzones"));
    const [joins, voice] = await Promise.all([
      measure("joins_grid", () => joinsOrUnavailable(args, db, window, "/hotzones")),
      (args.readVoiceHoursFn ?? readVoiceHours)(args.env),
    ]);
    await measure("board_view", () =>
      record(args, db, {
        boardKey: "hotzones",
        scope: "overall",
        season: label,
        resultCount: joins.total,
      }),
    );
    return { joins, voice };
  });
  args.setHeaders(PUBLIC_HEADERS);
  return {
    season: label,
    joins,
    voice,
    retentionNote: joinsRetentionNote(window),
    appUrl: args.env.APP_URL,
  };
}

export type HotzoneSignalData = { season: string; appUrl: string } & (
  | ({ signal: "joins"; retentionNote: string | null } & HotzonesGrid)
  | { signal: "voice"; voice: VoiceHours }
  | { signal: "games" }
);

export async function loadHotzoneSignalData(
  args: HotzonesLoadArgs & { signalParam: string },
): Promise<HotzoneSignalData> {
  const { window, label } = seasonOrThrow(args.seasonParam, args.setHeaders);
  const signal = args.signalParam;
  if (!isHotzoneSignal(signal)) {
    args.setHeaders(noStoreHeaders());
    throw hotzoneSignalNotFound();
  }
  const { db } = await dbOrUnavailable(args, "/hotzones/:signal");
  const page = { season: label, appUrl: args.env.APP_URL };
  const viewed = (resultCount: number) =>
    record(args, db, {
      boardKey: `hotzones/${signal}`,
      scope: "overall",
      season: label,
      resultCount,
    });
  if (signal === "joins") {
    const joins = await joinsOrUnavailable(args, db, window, "/hotzones/:signal");
    await viewed(joins.total);
    args.setHeaders(PUBLIC_HEADERS);
    return { ...page, signal, ...joins, retentionNote: joinsRetentionNote(window) };
  }
  const voice =
    signal === "voice" ? await (args.readVoiceHoursFn ?? readVoiceHours)(args.env) : null;
  await viewed(0);
  args.setHeaders(PUBLIC_HEADERS);
  return voice ? { ...page, signal: "voice", voice } : { ...page, signal: "games" };
}

export async function dispatchHotzonesRequest(
  request: Request,
  env: Env,
  render: () => Promise<Response>,
  guard: KitPublicReadGuard = kitPublicReadGuard,
  requestId?: unknown,
): Promise<Response> {
  if (!parseSeasonParam(new URL(request.url).searchParams.get("season"))) return render();
  const limited = await guard(request, env, requestId);
  return limited ?? render();
}
