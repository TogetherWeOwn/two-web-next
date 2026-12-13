import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { dbFor } from "../../../../src/admin/db";
import { alertRequestError } from "../../../../src/alerts";
import { loadHotzonesIndexData } from "../../../../src/kit-hotzones";
import { renderHotzoneGrid, renderPeriodPicker } from "../../../../src/hotzones/pages";

export const csr = false;

export const load: PageServerLoad = async ({ url, locals, setHeaders }) => {
  try {
    const data = await loadHotzonesIndexData({
      env,
      seasonParam: url.searchParams.get("season"),
      setHeaders,
      dbForFn: dbFor,
      requestId: locals.requestId,
    });
    return {
      season: data.season,
      joinsHtml: await renderHotzoneGrid(
        data.joins.cells,
        `Join activity for season ${data.season}`,
      ),
      joinsTotal: data.joins.total,
      eventCount: data.joins.eventCount,
      voiceHtml: await renderHotzoneGrid(
        data.voice.cells,
        "Season-independent seeded estimate of voice activity",
      ),
      gamesHtml: await renderHotzoneGrid(
        data.games.cells,
        "Season-independent seeded estimate of games activity",
      ),
      retentionNote: data.retentionNote,
      appUrl: data.appUrl,
      periodPickerHtml: renderPeriodPicker("/hotzones", data.season),
    };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 400) error(400, "Unknown season");
    if (typeof status !== "number")
      alertRequestError(err, { method: "GET", route: "/hotzones", requestId: locals.requestId });
    error(503, "Hot zones temporarily unavailable");
  }
};
