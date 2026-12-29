import { cachedRead } from "../counts";
import { botDatabaseUrl } from "../db/connection";
import type { Env } from "../env";
import type { HeatGrid } from "./aggregates";

/** The average number of people in voice for each hour of the week. */
export type VoiceHours =
  | { state: "measured"; cells: HeatGrid; through: string }
  /** The bot has not watched four full weeks yet. */
  | { state: "counting" }
  | { state: "unavailable" };

const read = cachedRead<VoiceHours>("hotzones.voice", { state: "unavailable" }, async (sql) => {
  const rows = await sql<Record<string, unknown>[]>`
    SELECT dow, hour, avg_in_voice, measured_through, source
    FROM web_v1.voice_heat LIMIT 169
  `;
  return voiceHours(rows);
});

function coordinate(value: unknown, limit: number): number {
  const n = typeof value === "string" && /^\d+(?:\.0+)?$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n >= limit) {
    throw new Error("VoiceHeatMalformed");
  }
  return n;
}

export function voiceHours(rows: Record<string, unknown>[]): VoiceHours {
  if (rows.length !== 168) throw new Error("VoiceHeatIncomplete");
  // The bot decides once for the whole grid, so every row says the same.
  if (rows.some((row) => row.source !== "measured")) return { state: "counting" };
  const cells: (number | undefined)[][] = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }),
  );
  for (const row of rows) {
    const dow = coordinate(row.dow, 7);
    const hour = coordinate(row.hour, 24);
    const average = row.avg_in_voice;
    // The bot counts weekdays from Monday and this site counts them from Sunday.
    const day = cells[(dow + 1) % 7];
    if (day && typeof average === "number" && average >= 0) {
      day[hour] = Math.round(average * 10) / 10;
    }
  }
  if (!complete(cells)) throw new Error("VoiceHeatMalformed");
  const through = rows[0]!.measured_through;
  if (typeof through !== "string" || Number.isNaN(Date.parse(through))) {
    throw new Error("VoiceHeatMalformed");
  }
  return { state: "measured", cells, through };
}

/** An hour nobody reported must not look like an hour when nobody was there. */
const complete = (cells: (number | undefined)[][]): cells is HeatGrid =>
  cells.every((day) => day.length === 24 && !day.includes(undefined));

export const readVoiceHours = (env: Env): Promise<VoiceHours> => read(botDatabaseUrl(env));
