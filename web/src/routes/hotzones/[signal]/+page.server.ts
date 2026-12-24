import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { dbFor } from "../../../../../src/admin/db";
import { alertRequestError } from "../../../../../src/alerts";
import { parseSeasonParam } from "../../../../../src/hotzones/season";
import { isHotzoneSignal } from "../../../../../src/hotzones/aggregates";
import { loadHotzoneSignalData } from "../../../../../src/kit-hotzones";
import {
  renderHotzoneGrid,
  renderPeriodPicker,
  renderVoiceHours,
} from "../../../../../src/hotzones/pages";

export const csr = false;

export const load: PageServerLoad = async ({ params, url, locals, setHeaders }) => {
  if (!parseSeasonParam(url.searchParams.get("season"))) {
    setHeaders({ "cache-control": "private, no-store" });
    error(400, "Unknown season");
  }
  if (!isHotzoneSignal(params.signal)) {
    setHeaders({ "cache-control": "private, no-store" });
    error(404, "Not found");
  }
  try {
    const data = await loadHotzoneSignalData({
      env,
      seasonParam: url.searchParams.get("season"),
      signalParam: params.signal,
      setHeaders,
      dbForFn: dbFor,
      requestId: locals.requestId,
    });
    const page = {
      season: data.season,
      appUrl: data.appUrl,
      periodPickerHtml: renderPeriodPicker(`/hotzones/${data.signal}`, data.season),
    };
    if (data.signal === "joins")
      return {
        ...page,
        signal: data.signal,
        gridHtml: await renderHotzoneGrid(data.cells, `Join activity for season ${data.season}`),
        total: data.total,
        eventCount: data.eventCount,
        retentionNote: data.retentionNote,
      };
    if (data.signal === "voice")
      return { ...page, signal: data.signal, voiceHtml: await renderVoiceHours(data.voice) };
    return { ...page, signal: data.signal };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 400) error(400, "Unknown season");
    if (status === 404) error(404, "Not found");
    if (typeof status !== "number")
      alertRequestError(err, {
        method: "GET",
        route: "/hotzones/:signal",
        requestId: locals.requestId,
      });
    error(503, "Hot zones temporarily unavailable");
  }
};
