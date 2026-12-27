import { renderEventsPage } from "./helpers/kit-events-html";
import app from "./app";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import { loadCalendarPageModel, resolveCalendarInput } from "../src/events/page-models.server";
import { listCalendarPast, listUpcoming, listUpcomingForMonth } from "../src/events/reads";
import {
  MISSING_DISCORD,
  partialEvent,
  partialData,
  partialModel,
} from "./helpers/calendar-discord-partial";
import { renderKitEvents } from "./helpers/calendar-game-recovery";

vi.mock("../src/events/reads", async (original) => ({
  ...(await original<typeof import("../src/events/reads")>()),
  listUpcoming: vi.fn(),
  listUpcomingForMonth: vi.fn(),
  listCalendarPast: vi.fn(),
  listPublishedGames: vi.fn(async () => []),
  persistedDiscordIds: vi.fn(async () => new Set<string>()),
}));

const db = {} as Db;
const discord = {
  upcoming: vi.fn(async () => []),
  lastReadFailed: () => true,
};
const env = {
  APP_URL: "https://calendar.example.test",
  ADMIN_DB: db,
  DISCORD_EVENTS: discord,
} as unknown as Env;
function notices(html: string): string[] {
  return [
    ...html.matchAll(
      /<(p|div|aside|section)\b[^>]*data-testid="events-partial-source"[^>]*>([\s\S]*?)<\/\1>/g,
    ),
  ]
    .map((match) => match[2]!)
    .filter((body) => /Discord[\s\S]*missing/i.test(body.replace(/<[^>]*>/g, " ")));
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAnonEventCacheForTests();
  vi.mocked(listCalendarPast).mockResolvedValue([]);
});

describe("partial-source empty month", () => {
  it.each(["document", "compiled page"] as const)(
    "%s announces both an unreadable page and the missing Discord source",
    async (adapter) => {
      const model = partialModel({ upcoming: [], past: [] });
      const data = partialData(model);
      const html =
        adapter === "compiled page"
          ? (await renderKitEvents(data, {})).body
          : await renderEventsPage(data);
      const status = html.match(/data-testid="events-search-status">([\s\S]*?)<\/p>/)?.[1] ?? "";
      expect(html).toContain('data-testid="events-page-unreadable"');
      expect(status).toContain("Events on page 2 can");
      expect(status).toMatch(MISSING_DISCORD);
      expect(notices(html)).toHaveLength(1);
    },
  );

  it("warns on an empty month of a non-empty schedule instead of reading as definitively empty", async () => {
    vi.mocked(listUpcoming).mockResolvedValue({
      rows: [],
      hasMore: false,
      totalPages: 1,
      total: 1,
    });
    vi.mocked(listUpcomingForMonth).mockResolvedValue([]);
    const response = await app.request("/events?view=calendar&month=2099-05", undefined, env);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="events-calendar-grid"');
    expect(html).not.toContain('data-testid="events-empty-error"');
    expect(notices(html)).toHaveLength(1);
  });

  it("never claims rows are shown where an out-of-range page renders none", async () => {
    vi.mocked(listUpcoming).mockResolvedValue({
      rows: [],
      hasMore: false,
      totalPages: 2,
      total: 25,
    });
    const response = await app.request("/events?q=chess&page=9", undefined, env);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="events-out-of-range"');
    const [notice] = notices(html);
    expect(notice).toBeDefined();
    expect(notice!.replace(/<[^>]*>/g, " ")).not.toMatch(/shown below|listed below/i);
  });
});

describe("failed-empty notice precedence", () => {
  for (const adapter of ["document", "compiled page"] as const) {
    it.each(["empty calendar", "past-only search"] as const)(
      `${adapter} renders only the full error for a failed %s`,
      async (scenario) => {
        vi.mocked(listUpcoming).mockResolvedValue({
          rows: [],
          hasMore: false,
          totalPages: 0,
          total: 0,
        });
        vi.mocked(listUpcomingForMonth).mockResolvedValue([]);
        const input: Record<string, string> =
          scenario === "empty calendar"
            ? { view: "calendar", month: "2099-05" }
            : { q: "chess", past: "1" };
        if (scenario === "past-only search") {
          vi.mocked(listCalendarPast).mockResolvedValue([
            {
              ...partialEvent(2),
              startsAt: new Date("2020-01-01T20:00:00Z"),
              endsAt: new Date("2020-01-01T22:00:00Z"),
            },
          ]);
        }

        let html: string;
        if (adapter === "compiled page") {
          const model = await loadCalendarPageModel({
            db,
            input: resolveCalendarInput(input),
            includeDrafts: false,
            discord,
            now: new Date("2099-05-01T12:00:00Z"),
          });
          html = (await renderKitEvents(partialData(model), {})).body;
        } else {
          const response = await app.request(
            `/events?${new URLSearchParams(input)}`,
            undefined,
            env,
          );
          expect(response.status).toBe(200);
          html = await response.text();
        }

        expect(html.match(/data-testid="events-empty-error"/g)).toHaveLength(1);
        expect(notices(html)).toHaveLength(0);
        expect(html).not.toContain('data-testid="events-partial-source"');
        expect(html.match(/data-testid="events-retry"/g)).toHaveLength(1);
        expect(html.match(/data-testid="discord-join"/g)).toHaveLength(1);
        expect(html).not.toContain('data-testid="events-empty-search"');
      },
    );
  }
});
