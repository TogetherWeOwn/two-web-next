import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import { type KitEventsLoadData, loadEventsPage } from "../src/kit-events";
import { gathering } from "./helpers/calendar-multiday-acceptance";
import { renderEventsPage } from "./helpers/kit-events-html";
import { attribute, elements, text } from "./helpers/calendar-navigation-acceptance";

const VIEWER = "100000000000000101";
const OTHER = "100000000000000102";
const NOW = new Date("2027-02-14T12:00:00Z");
const env = { APP_URL: "https://example.test", DISCORD_INVITE_URL: "https://discord.gg/example" };

const event = (eventKey: string, over: Partial<ReturnType<typeof gathering>> = {}) =>
  gathering({
    eventKey,
    title: `Night ${eventKey}`,
    startsAt: new Date("2027-02-15T20:00:00Z"),
    endsAt: new Date("2027-02-15T22:00:00Z"),
    status: "published",
    rsvpOpen: true,
    capacity: null,
    goingCount: 1,
    goingOccupancy: 1,
    ...over,
  });
const discordRow = {
  discordId: "42",
  status: "scheduled" as const,
  title: "Discord raid",
  startsAt: new Date("2027-02-16T20:00:00Z"),
  endsAt: null,
  location: null,
  description: null,
};

type Upcoming = KitEventsLoadData["upcoming"];
type Answer = [userId: string, eventKey: string, status: string];

function page(
  upcoming: Upcoming,
  answers: Answer[] | Error,
  { member = true, signedIn = true, view = "list", island = false } = {},
) {
  const reads: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    reads.push({ sql, params: [...params] });
    if (answers instanceof Error) throw answers;
    return { rows: answers.map((row) => [...row, null]) };
  }) as unknown as Db;
  const headers: Record<string, string> = {};
  const url = new URL(`https://example.test/events?view=${view}`);
  const load = async () => {
    const data = await loadEventsPage({
      env: env as never,
      url,
      method: "GET",
      island,
      request: new Request(url),
      setHeaders: (set) => Object.assign(headers, set),
      deleteJoinCookie: () => {},
      dbForFn: async () => db,
      sessionForFn: async () =>
        signedIn ? { userId: VIEWER, username: "sample", member, moderator: false } : null,
      journeyForFn: async () => null,
      modelForFn: async ({ input }) => ({
        state: { view: input.view, month: "2027-02", q: "", game: "", past: false, page: 1 },
        upcoming,
        past: [],
        zone: "UTC",
        totalPages: 1,
        emptyState: null,
        discordFailed: false,
        games: [],
        gameFilter: null,
      }),
      discordForFn: () => ({ upcoming: async () => [], lastReadFailed: () => false }),
      now: NOW,
    });
    if (data.queryTooLong) throw new Error("unexpected refusal");
    return data;
  };
  return { load, reads, headers };
}

type Element = ReturnType<typeof elements>[number];
const within = (node: Element): Element[] =>
  node.childNodes.flatMap((child) => ("tagName" in child ? [child, ...within(child)] : []));

/** What each row offers a member: the RSVP link, their own answer, or nothing. */
async function actions(data: KitEventsLoadData) {
  return Object.fromEntries(
    elements(await renderEventsPage(data), "article").map((row) => [
      attribute(row, "data-event-key"),
      within(row)
        .filter((node) =>
          ["event-rsvp", "event-own-rsvp"].includes(attribute(node, "data-testid") ?? ""),
        )
        .map(text)
        .join("|"),
    ]),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("a member's own answers on /events", () => {
  it("marks answered rows and offers RSVP on the rest", async () => {
    const { load, reads, headers } = page(
      [event("a"), event("b"), event("c"), event("d"), discordRow],
      [
        [VIEWER, "a", "going"],
        [VIEWER, "b", "waitlisted"],
        [VIEWER, "c", "maybe"],
      ],
    );
    expect(await actions(await load())).toEqual({
      a: "Going",
      b: "Waitlisted",
      c: "RSVP",
      d: "RSVP",
      "discord-42": "",
    });
    expect(headers["cache-control"]).toBe("private, no-store");
    expect(reads).toHaveLength(1);
    expect(reads[0]!.params).toEqual([VIEWER, "a", "b", "c", "d"]);
  });

  it("offers RSVP only where the event page takes an answer", async () => {
    const { load } = page(
      [
        event("full", { capacity: 1 }),
        event("paused", { rsvpOpen: false }),
        event("paused-going", { rsvpOpen: false }),
        event("cancelled", { status: "cancelled" }),
        event("cancelled-going", { status: "cancelled" }),
        event("draft", { status: "draft" }),
      ],
      [
        [VIEWER, "paused-going", "going"],
        [VIEWER, "cancelled-going", "going"],
      ],
    );
    expect(await actions(await load())).toEqual({
      full: "RSVP",
      paused: "",
      "paused-going": "Going",
      cancelled: "",
      "cancelled-going": "",
      draft: "",
    });
  });

  it("ignores another member's answer and keeps the viewer's id off the page", async () => {
    const { load } = page([event("a")], [[OTHER, "a", "going"]]);
    const data = await load();
    expect(await actions(data)).toEqual({ a: "RSVP" });
    expect(await renderEventsPage(data)).not.toContain(VIEWER);
    expect(data.session).toEqual({ username: "sample", member: true });
  });

  it("shows neither when the answers can't be read, and still serves the schedule", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { load } = page([event("a")], new Error("read failed"));
    const data = await load();
    expect(await actions(data)).toEqual({ a: "" });
    expect(data.member).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ["visitors", { signedIn: false }],
    ["signed-in people outside the server", { member: false }],
    ["the month view", { view: "calendar" }],
  ])("reads no answers for %s", async (_who, options) => {
    const { load, reads } = page([event("a")], [[VIEWER, "a", "going"]], options);
    const html = await renderEventsPage(await load());
    expect(reads).toEqual([]);
    expect(html).not.toContain('data-testid="event-own-rsvp"');
    expect(html).not.toContain('data-testid="event-rsvp"');
  });
});
