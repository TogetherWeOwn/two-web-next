import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GAME_ORIGIN, gameRecoveryFixture, gameRow } from "./helpers/calendar-game-recovery";
import { calendarLinks } from "./helpers/calendar-multiday-acceptance";
import { attribute, elements, links, params, text } from "./helpers/calendar-navigation-acceptance";
import { siteApp } from "./helpers/site-app";

const chess = {
  ...gameRow(1, "Chess", true),
  title: "Sunday chess",
  timezone: "America/Los_Angeles",
  createdAt: new Date("2026-05-01T12:00:00Z"),
  updatedAt: new Date("2026-05-01T12:00:00Z"),
  startsAt: new Date("2026-05-31T20:00:00Z"),
  endsAt: new Date("2026-05-31T22:00:00Z"),
};
const { db } = gameRecoveryFixture({ upcomingRows: [], pastRows: [chess] });

async function openCalendar(path) {
  const response = await siteApp.request(path, undefined, {
    APP_URL: GAME_ORIGIN,
    ADMIN_DB: db,
    DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
    DISCORD_INVITE_URL: "https://discord.gg/example",
  });
  expect(response.status).toBe(200);
  const html = await response.text();
  const anchors = links(html);
  const href = (name) => anchors.find((link) => link.name === name).href;
  const status = elements(html, "p").find(
    (node) => attribute(node, "data-testid") === "calendar-month-status",
  );
  return {
    thisMonth: href("This month"),
    calendarMonth: params(href("Calendar")).search.month,
    announcement: text(status),
    today: elements(html, "td")
      .filter((cell) => attribute(cell, "aria-current") === "date")
      .map((cell) => attribute(cell, "data-date")),
    chessDates: calendarLinks(html)
      .filter((link) => link.text.includes(chess.title))
      .map((link) => link.day),
  };
}

const mayCalendar = {
  calendarMonth: "2026-05",
  announcement: "May 2026",
  today: ["2026-05-31"],
  chessDates: ["2026-05-31"],
};

let fallback;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-01T00:30:00Z"));
  fallback = await openCalendar("/events?game=Chess&past=1&view=calendar&month=2026-13");
});
afterAll(() => vi.useRealTimers());

it("This month opens May and shows the ended chess event on today's date in Los Angeles", async () => {
  expect(params(fallback.thisMonth).search).toEqual({
    game: "Chess",
    past: "1",
    view: "calendar",
    month: "2026-05",
  });
  expect(await openCalendar(fallback.thisMonth)).toMatchObject(mayCalendar);
});

it("bug f5637a8d: with no upcoming events, an invalid month opens the schedule's current month and shows today's past event", () => {
  expect(fallback).toMatchObject(mayCalendar);
});
