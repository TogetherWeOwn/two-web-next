import { expect, it } from "vitest";
import { voiceHours } from "../src/hotzones/voice";

it("keeps the measured week when PostgreSQL returns whole hours as decimal strings", () => {
  const rows = Array.from({ length: 168 }, (_, i) => ({
    dow: Math.floor(i / 24),
    hour: (i % 24).toFixed(1),
    avg_in_voice: i === 0 ? 6.25 : 0,
    measured_through: "2026-12-23T00:00:00Z",
    source: "measured",
  }));

  const hours = voiceHours(rows);
  if (hours.state !== "measured") throw new Error(hours.state);
  expect(hours.cells[1]![0]).toBe(6.3);
});
