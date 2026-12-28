import { it, expect, vi } from "vitest";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import { eventPages } from "./helpers/events-app";
import { calendarLinks } from "./helpers/calendar-multiday-acceptance";
import { attribute, elements, links, text } from "./helpers/calendar-navigation-acceptance";

let db;
useEventReadFixture(async (f) => {
  db = f.db;
  await f.client`insert into events(event_key,title,starts_at,ends_at,timezone,status)
    select 'la-'||i,'Local','2027-01-15 13:00Z'::timestamptz+i*interval '1 hour',
    '2027-01-15 14:00Z'::timestamptz+i*interval '1 hour','America/Los_Angeles','published'
    from generate_series(1,20) i`;
  await f.client`insert into events(event_key,title,starts_at,ends_at,timezone,status)
    values('last','Last','2027-02-01 01:30:00.000500Z','2027-02-01 02:00Z','UTC','published')`;
});

it("keeps the announced Discord zone and date through a jump to page two and back", async () => {
  vi.setSystemTime(new Date("2027-01-15T12:00Z"));
  try {
    const rows = ["01", "15"].map((day) => ({
      discordId: "12345678901234567" + day,
      title: "Night" + day,
      status: "scheduled",
      startsAt: new Date("2027-02-" + day + "T01:30Z"),
      endsAt: null,
      location: null,
      description: null,
    }));
    async function get(url) {
      const r = await eventPages().request(
        url,
        {},
        {
          APP_URL: "https://calendar.example.test",
          ADMIN_DB: db,
          DISCORD_INVITE_URL: "https://discord.gg/example",
          DISCORD_EVENTS: { upcoming: async () => rows, lastReadFailed: () => false },
        },
      );
      expect(r.status).toBe(200);
      return r.text();
    }
    const feb = await get("/events?view=calendar&month=2027-02");
    const note = elements(feb, "p").map(text).join(" ");
    const entry = calendarLinks(feb).find((e) => e.text.includes("Night15"));
    expect.soft(note).toContain("Discord events without a time zone use America/Los_Angeles.");
    expect.soft(entry.text).toContain("17:30 America/Los_Angeles");
    expect.soft(entry.day).toBe("2027-02-14");

    const jan = await get("/events?view=calendar&month=2027-01");
    const jump = calendarLinks(jan).find((e) => e.text.includes("Night01"));
    expect(jump.day).toBe("2027-01-31");
    const list = await get(jump.href);
    expect(elements(list, "h4").map(text)).toEqual(["Last", "Night01", "Night15"]);
    const card = elements(list, "article").find((e) =>
      jump.href.endsWith("#" + attribute(e, "id")),
    );
    expect(text(card)).toContain("Sun 31 Jan, 17:30");
    expect(text(card)).toContain("America/Los_Angeles");
    const back = links(list).find((l) => l.name === "Calendar").href;
    expect(calendarLinks(await get(back)).map((e) => e.href)).toContain(jump.href);
  } finally {
    vi.useRealTimers();
  }
});
