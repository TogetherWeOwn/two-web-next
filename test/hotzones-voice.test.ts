import { afterAll, describe, expect, it } from "vitest";
import { voiceHours, type VoiceHours } from "../src/hotzones/voice";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/HotzoneVoice.svelte");
afterAll(cleanup);
const renderVoiceHours = (hours: VoiceHours) => renderPage({}, { hours });

/** The bot publishes one row for each hour of the week, with Monday as day 0. */
const week = (over: (dow: number, hour: number) => Record<string, unknown> = () => ({})) =>
  Array.from({ length: 168 }, (_, index) => {
    const [dow, hour] = [Math.floor(index / 24), index % 24];
    return {
      dow,
      hour,
      avg_in_voice: 0,
      measured_through: "2026-12-23T23:55:00.000Z",
      source: "measured",
      ...over(dow, hour),
    };
  });

describe("voice hours from the bot", () => {
  it("puts Monday 20:00 under Monday and Sunday 21:00 under Sunday", () => {
    const hours = voiceHours(
      week((dow, hour) => ({
        avg_in_voice: dow === 0 && hour === 20 ? 6.25 : dow === 6 && hour === 21 ? 9 : 0,
      })),
    );
    if (hours.state !== "measured") throw new Error(hours.state);
    expect(hours.cells[1]![20]).toBe(6.3);
    expect(hours.cells[0]![21]).toBe(9);
    expect(hours.cells.flat().filter(Boolean)).toHaveLength(2);
    expect(renderVoiceHours(hours)).toContain("over the four weeks to December 23, 2026.");
  });

  it("shows no grid until the bot has four full weeks", () => {
    const hours = voiceHours(week(() => ({ source: "insufficient", avg_in_voice: null })));
    expect(hours).toEqual({ state: "counting" });
    expect(renderVoiceHours(hours)).not.toContain("<table");
  });

  it.each([
    ["a missing hour", week().slice(1)],
    ["an hour without an average", week((dow) => (dow === 3 ? { avg_in_voice: null } : {}))],
    ["a day that does not exist", week((dow) => (dow === 3 ? { dow: 9 } : {}))],
    ["no date", week(() => ({ measured_through: null }))],
  ])("refuses %s instead of filling it in", (_, rows) => {
    expect(() => voiceHours(rows)).toThrow(/VoiceHeat/);
  });
});
