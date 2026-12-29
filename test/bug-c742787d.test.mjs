import postgres from "postgres";
import { beforeAll, expect, it, vi } from "vitest";
import app from "./app";
import { htmlText } from "./helpers/html-text";
import { createWebV1Fixture } from "./helpers/web-v1-fixture";

vi.mock("postgres", { spy: true });

async function voicePages(database) {
  // Distinct bot URLs keep the cached week from crossing between cases.
  const env = {
    APP_URL: "https://example.test",
    BOT_DATABASE_URL: `postgres://bot.test/${database}`,
  };
  const pages = {};
  for (const path of ["/hotzones", "/hotzones/voice"]) {
    const response = await app.request(path, {}, env);
    expect(response.status, path).toBe(200);
    const html = await response.text();
    const grid = html
      .match(/<table\b[^>]*>[\s\S]*?<\/table>/g)
      ?.find((table) => htmlText(table).includes("Average number of people in voice"));
    pages[path] = {
      unavailable: htmlText(html).includes("Voice activity is unavailable right now."),
      cells: grid?.match(/<td\b/g)?.length ?? 0,
      mondayMidnight: grid ? htmlText(grid).match(/\bMonday (\S+)/)?.[1] : null,
    };
  }
  return pages;
}

let completeWeek;
let missingHour;

beforeAll(async () => {
  const { sql, dispose } = await createWebV1Fixture(process.env.DATABASE_URL);
  try {
    // Keep the app's reads on the fixture's rollback-only PostgreSQL connection.
    postgres.mockReturnValue(Object.assign((...args) => sql(...args), { end: async () => {} }));
    await sql`
      CREATE TABLE web_v1.voice_heat AS
      SELECT i / 24 AS dow, i % 24 AS hour,
             (CASE WHEN i = 0 THEN 6.25 ELSE 0 END)::float8 AS avg_in_voice,
             '2026-12-23T00:00:00Z' AS measured_through, 'measured' AS source
      FROM generate_series(0, 167) AS hours(i)
    `;
    completeWeek = await voicePages("complete");
    const changed = await sql`
      UPDATE web_v1.voice_heat SET hour = NULL WHERE dow = 0 AND hour = 0
    `;
    expect(changed.count).toBe(1);
    missingHour = await voicePages("missing");
  } finally {
    postgres.mockRestore();
    await dispose();
  }
});

it.skipIf(!process.env.DATABASE_URL)(
  "shows the Monday midnight average on both hotzones pages when the hour is zero",
  () => {
    const measured = { unavailable: false, cells: 168, mondayMidnight: "6.3" };
    expect(completeWeek).toEqual({ "/hotzones": measured, "/hotzones/voice": measured });
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug c742787d: both hotzones pages show voice activity as unavailable when an hour is null",
  () => {
    const unavailable = { unavailable: true, cells: 0, mondayMidnight: null };
    expect(missingHour).toEqual({ "/hotzones": unavailable, "/hotzones/voice": unavailable });
  },
);
