import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { dbFor } from "../../../../src/admin/db";
import { alertRequestError } from "../../../../src/alerts";
import { loadHotzonesIndexData } from "../../../../src/kit-hotzones";
import { utcPeriodShortcuts } from "../../../../src/hotzones/season";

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
      joins: data.joins.cells,
      joinsTotal: data.joins.total,
      eventCount: data.joins.eventCount,
      voice: data.voice.cells,
      games: data.games.cells,
      retentionNote: data.retentionNote,
      appUrl: data.appUrl,
      shortcuts: utcPeriodShortcuts(),
    };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 400) error(400, "Unknown season");
    if (typeof status !== "number")
      alertRequestError(err, { method: "GET", route: "/hotzones", requestId: locals.requestId });
    error(503, "Hot zones temporarily unavailable");
  }
};
