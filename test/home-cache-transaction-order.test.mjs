import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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

it("keeps the titles selected after an edit when transaction setup delays the first guest", async () => {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let starts = 0;
  let titles = original;
  const db = drizzle(async (sql, params) => {
    // Hold both transactions at their timeout setup, before either reads a title.
    if (sql.includes("set_config") && ++starts <= 2) {
      if (starts === 2) ready.resolve();
      await resume.promise;
    }
    if (sql.includes('from "featured_contents"')) {
      return { rows: [[1, titles.featured, null, null, null, null, null, null]] };
    }
    if (sql.includes('from "events"') && sql.includes('"title"')) {
      const event = scheduleSearchEvent({ title: titles.upcoming });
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

  const first = visit();
  await ready.promise;
  expect(await visit()).toEqual(original);
  titles = updated;
  resume.resolve();
  expect(await first).toEqual(updated);

  // The next guest should get the cached result even if the rows change again.
  titles = original;
  expect(await visit()).toEqual(updated);
});
