import { beforeAll, expect, it, vi } from "vitest";
import { htmlText } from "./helpers/html-text";
import app from "./helpers/site-app";

const week = Array.from({ length: 168 }, (_, index) => ({
  dow: Math.floor(index / 24),
  hour: index % 24,
  avg_in_voice: [0, 2, 6.25][index % 3],
  measured_through: "2026-12-23T23:55:00.000Z",
  source: "measured",
}));

vi.mock("postgres", () => ({
  default: () => Object.assign(async () => week, { end: async () => {} }),
}));

const env = {
  APP_URL: "https://next.example.test",
  BOT_DATABASE_URL: "postgres://fixture.test/bot",
};
const voiceCells = {};

beforeAll(async () => {
  for (const path of ["/hotzones", "/hotzones/voice"]) {
    const response = await app.request(path, {}, env);
    expect(response.status, path).toBe(200);
    const tables = (await response.text()).match(/<table\b[^>]*>[\s\S]*?<\/table>/g) ?? [];
    const voice = tables.find((table) =>
      htmlText(table).includes("Average number of people in voice"),
    );
    expect(voice, path).toBeDefined();
    voiceCells[path] = [...voice.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)]
      .slice(0, 3)
      .map((cell) => htmlText(cell[1]));
  }
});

it("rounds a fractional voice average to one decimal on both pages", () => {
  for (const [path, cells] of Object.entries(voiceCells)) {
    expect(cells.map(Number), path).toEqual([0, 2, 6.3]);
    expect(cells[2], path).toBe("6.3");
  }
});

it("bug ce4ef30d: shows whole voice averages with one decimal on both pages", () => {
  expect(voiceCells).toEqual({
    "/hotzones": ["0.0", "2.0", "6.3"],
    "/hotzones/voice": ["0.0", "2.0", "6.3"],
  });
});
