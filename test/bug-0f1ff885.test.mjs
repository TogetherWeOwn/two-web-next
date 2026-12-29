import { afterAll, expect, it, vi } from "vitest";
import { shownTransients } from "../src/events/discord-transients-live";
import { calendarLinks } from "./helpers/calendar-multiday-acceptance";
import { attribute, elements, links } from "./helpers/calendar-navigation-acceptance";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import { eventPages } from "./helpers/events-app";

const discordEvent = {
  id: "1234567890123456789",
  name: "Discord game night",
  status: 1,
  scheduled_start_time: "2027-02-01T01:30:00Z",
  scheduled_end_time: "2027-02-01T02:30:00Z",
};

async function discordDays(db) {
  const app = eventPages();
  const env = {
    APP_URL: "https://calendar.example.test",
    DISCORD_INVITE_URL: "https://discord.gg/example",
    ADMIN_DB: db,
    DISCORD_EVENTS: {
      upcoming: async (now) => shownTransients([discordEvent], now),
      lastReadFailed: () => false,
    },
  };
  async function get(path) {
    const response = await app.request(path, undefined, env);
    expect(response.status).toBe(200);
    return response.text();
  }

  const cardId = `event-discord-${discordEvent.id}`;
  const list = await get("/events");
  const cards = elements(list, "article").filter((card) => attribute(card, "id") === cardId);
  expect(cards).toHaveLength(1);

  const january = await get("/events?view=calendar&month=2027-01");
  const next = links(january).find((link) => link.name === "Next month");
  const february = await get(next.href);
  expect(january).toContain("January 2027");
  expect(february).toContain("February 2027");

  function inMonthDays(html, month) {
    return calendarLinks(html)
      .filter(({ day, href }) => day.startsWith(month) && href.endsWith(`#${cardId}`))
      .map(({ day }) => day);
  }
  const days = [...inMonthDays(january, "2027-01"), ...inMonthDays(february, "2027-02")];
  expect(days.length).toBeGreaterThan(0);
  return days;
}

let utcDays;
let pacificDays;

useEventReadFixture(async ({ client, db }) => {
  vi.setSystemTime(new Date("2027-01-15T12:00:00Z"));
  await client`insert into events (event_key, title, starts_at, ends_at, timezone, status)
    values ('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'Local game night', '2027-01-30T20:00:00Z',
            '2027-01-30T22:00:00Z', 'UTC', 'published')`;
  utcDays = await discordDays(db);
  await client`update events set timezone = 'America/Los_Angeles'
    where event_key = '01ARZ3NDEKTSV4RRFFQ69G5FAV'`;
  pacificDays = await discordDays(db);
});

afterAll(() => vi.useRealTimers());

it("shows the Discord event only on February 1 when both months use UTC", () => {
  expect(utcDays).toEqual(["2027-02-01"]);
});

it("bug 0f1ff885: a Discord-only event has one start date across adjacent months", () => {
  expect(pacificDays).toHaveLength(1);
});
