import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "./app";
import { encodeEventRow } from "./helpers/pg-proxy-event-projection";
import {
  document,
  scheduleSearchEvent,
  scheduleSearchNow,
  tag,
  testId,
  text,
} from "./helpers/schedule-search-context-acceptance";

const original = { featured: "Spring league", upcoming: "Chess practice" };
const updated = { featured: "Summer league", upcoming: "Chess finals" };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(scheduleSearchNow);
});
afterAll(() => vi.useRealTimers());

async function nextGuestTitles(firstToFinish) {
  let current;
  const db = drizzle(async (sql, params) => {
    const snapshot = current;
    if (sql.includes('from "featured_contents"')) {
      snapshot.featured.resolve();
      await snapshot.release.promise;
      return { rows: [[1, snapshot.titles.featured, null, null, null, null, null, null]] };
    }
    if (sql.includes('from "events"') && sql.includes('"title"')) {
      snapshot.upcoming.resolve();
      await snapshot.release.promise;
      const event = scheduleSearchEvent({ title: snapshot.titles.upcoming });
      const row = encodeEventRow(sql, params, event, (value) =>
        value instanceof Date ? value.toISOString() : value,
      );
      return { rows: [row] };
    }
    return { rows: [] };
  });
  db.transaction = (run) => run(db);
  const env = {
    APP_URL: "https://next.example.test",
    DISCORD_INVITE_URL: "https://discord.gg/example",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    ADMIN_DB: db,
    DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
  };

  async function visit() {
    const response = await app.request("/", {}, env);
    expect(response.status).toBe(200);
    const page = document(await response.text());
    return {
      featured: text(tag(testId(page, "featured-item")[0], "h3")[0]),
      upcoming: text(tag(testId(page, "home-events-list")[0], "h4")[0]),
    };
  }

  async function start(titles) {
    const featured = Promise.withResolvers();
    const upcoming = Promise.withResolvers();
    const release = Promise.withResolvers();
    current = { titles, featured, upcoming, release };
    const page = visit();
    await Promise.all([featured.promise, upcoming.promise]);
    return async () => {
      release.resolve();
      expect(await page).toEqual(titles);
    };
  }

  const finishOlder = await start(original);
  // An edit in another Worker changes the rows without retiring this isolate's cache.
  const finishNewer = await start(updated);
  if (firstToFinish === "older") {
    await finishOlder();
    await finishNewer();
  } else {
    await finishNewer();
    await finishOlder();
  }
  return visit();
}

it("shows the next guest the updated titles when homepage reads finish in order", async () => {
  expect(await nextGuestTitles("older")).toEqual(updated);
});

describe("when the older homepage read finishes last", () => {
  let titles;

  beforeAll(async () => {
    titles = await nextGuestTitles("newer");
    expect([original.featured, updated.featured]).toContain(titles.featured);
    expect([original.upcoming, updated.upcoming]).toContain(titles.upcoming);
  });

  it("bug 8c3d31c7: the next guest still sees the newer featured and upcoming titles", () => {
    expect(titles).toEqual(updated);
  });
});
