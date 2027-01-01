import { beforeAll, expect, it, vi } from "vitest";
import { discordScheduleEvent } from "./helpers/calendar-cancellation";
import { elements, links, text } from "./helpers/calendar-navigation-acceptance";
import { eventPages } from "./helpers/events-app";
import { createMemberDataFixture } from "./helpers/member-data-db";

async function schedule(db, time) {
  const app = eventPages();
  const discord = {
    ...discordScheduleEvent(),
    title: `Discord ${time}`,
    startsAt: new Date(`2099-01-16T${time}:00Z`),
  };
  const env = {
    APP_URL: "https://calendar.example.test",
    ADMIN_DB: db,
    DISCORD_INVITE_URL: "https://discord.gg/fixture",
    DISCORD_EVENTS: { upcoming: async () => [discord], lastReadFailed: () => false },
  };
  async function page(path) {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(200);
    return response.text();
  }

  const first = await page("/events");
  const next = links(first).find((link) => link.name === "Next page");
  expect(next?.href).toBe("/events?page=2");
  const second = await page(next.href);
  const titles = [first, second].flatMap((html) => elements(html, "h4").map(text));
  expect(titles).toHaveLength(22);
  const lastThree = titles.slice(-3);
  expect(lastThree.toSorted()).toEqual([discord.title, "Local 19:00", "Local 20:00"]);
  return lastThree;
}

let earlier;
let later;

beforeAll(async () => {
  const fixture = await createMemberDataFixture(process.env.DATABASE_URL);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-15T12:00:00Z"));
  try {
    await fixture.client`
      insert into events (event_key, title, starts_at, ends_at, timezone, status)
      select 'local-' || n, 'Local ' || lpad(n::text, 2, '0') || ':00',
        '2099-01-16 00:00Z'::timestamptz + n * interval '1 hour',
        '2099-01-16 01:00Z'::timestamptz + n * interval '1 hour', 'UTC', 'published'
      from generate_series(0, 20) as n`;
    earlier = await schedule(fixture.db, "19:59");
    later = await schedule(fixture.db, "20:01");
  } finally {
    vi.useRealTimers();
    await fixture.dispose();
  }
});

it.skipIf(!process.env.DATABASE_URL)(
  "lists a 19:59 Discord event before the 20:00 event on the next page",
  () => {
    expect(earlier).toEqual(["Local 19:00", "Discord 19:59", "Local 20:00"]);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug 6040bcb0: keeps Discord and local events in start order across pages",
  () => {
    expect(later).toEqual(["Local 19:00", "Local 20:00", "Discord 20:01"]);
  },
);
