// Event detail database groups: reads waiting together on one client share a
// bound transaction (#3227), so a read issued only after another returns costs
// a group of its own. With a split store, the going counts start beside the
// neighbors, related and series reads, not in a group before them. The
// cancelled page issues its counts, alternatives and next date together.
//
// Each fake read records when it is issued and stays pending until released,
// so "issued together" means every read was issued before any of them settled.
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import type { KitRequestSession } from "../src/kit-session";
import { resolveKitEventDetail, type KitEventDetailStore } from "../src/events/kit-detail";
import type { EventNeighbors, PublicEvent, PublicEventRow } from "../src/events/reads";

const APP_URL = "https://next.example.test";
const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const ROW = {
  id: 7,
  icsSequence: 4n,
  eventKey: KEY,
  title: "Chess night",
  description: "Bring a friend & a board.",
  game: "Chess",
  startsAt: new Date("2030-01-10T20:00:00Z"),
  endsAt: new Date("2030-01-10T22:00:00Z"),
  timezone: "UTC",
  location: "The lobby",
  capacity: 10,
  status: "published",
  rsvpOpen: true,
  accessibilityNotes: null,
} as unknown as PublicEventRow;

const GUEST: KitRequestSession = { status: "authenticated", session: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function splitStore(row: PublicEventRow) {
  const issued: string[] = [];
  const going = deferred<PublicEvent>();
  // A test may reject the counts before the resolver reads them.
  going.promise.catch(() => {});
  const pending = <T>(name: string, value: T) => {
    issued.push(name);
    return going.promise.then(() => value);
  };
  const store: KitEventDetailStore = {
    dbForFn: async () => ({}) as Db,
    getEventFn: vi.fn(async () => {
      throw new Error("the split store never takes the combined read");
    }),
    getEventRowFn: vi.fn(async () => {
      issued.push("row");
      return row;
    }),
    goingFn: vi.fn((_db: Db, read: PublicEventRow) => {
      issued.push("going");
      return going.promise.then((counted) => ({ ...read, ...counted }));
    }),
    neighborsFn: vi.fn(() => pending<EventNeighbors>("neighbors", { previous: null, next: null })),
    relatedFn: vi.fn(() => pending("related", [])),
    seriesFn: vi.fn(() => pending("series", null)),
    attendeesFn: vi.fn(async () => []),
    viewerRsvpFn: vi.fn(async () => null),
    waitlistFn: vi.fn(async () => null),
    suggestionsFn: async () => [],
  };
  return { store, issued, going };
}

function resolveWith(store: KitEventDetailStore, session: KitRequestSession = GUEST) {
  return resolveKitEventDetail({
    key: KEY,
    search: "",
    path: `/e/${KEY}`,
    env: { APP_URL } as unknown as Env,
    session,
    joinResult: null,
    setHeaders: () => {},
    store,
  });
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("event detail database groups", () => {
  it("issues the going counts beside the neighbors, related and series reads", async () => {
    const { store, issued, going } = splitStore(ROW);
    const outcome = resolveWith(store);
    await settle();
    // Every read is issued while the counts are still pending: one group.
    expect(issued).toEqual(["row", "going", "neighbors", "related", "series"]);
    going.resolve({ goingCount: 3, goingOccupancy: 4 } as PublicEvent);
    const result = await outcome;
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("unreachable");
    expect(result.model).toMatchObject({ goingCount: 3, goingOccupancy: 4 });
    expect(store.getEventFn).not.toHaveBeenCalled();
  });

  it("issues a cancelled page's counts, alternatives and next date together", async () => {
    const { store, issued, going } = splitStore({ ...ROW, status: "cancelled" });
    const outcome = resolveWith(store);
    await settle();
    expect(issued).toEqual(["row", "going", "related", "series"]);
    going.resolve({ goingCount: 5, goingOccupancy: 5 } as PublicEvent);
    const result = await outcome;
    expect(result.kind).toBe("gone");
    if (result.kind !== "gone") throw new Error("unreachable");
    expect(result.model.existingResponses).toBe(5);
  });

  it.each(["published", "cancelled"])(
    "answers 503 when the %s page's count read fails",
    async (status) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { store, going } = splitStore({ ...ROW, status } as PublicEventRow);
        const outcome = resolveWith(store);
        going.reject(Object.assign(new Error("counts down"), { status: 503 }));
        const result = await outcome;
        expect(result).toMatchObject({ kind: "unavailable", status: 503 });
        // The outage answers before any decorative read's own warning.
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    },
  );

  it("never reads the counts for a draft a guest cannot see", async () => {
    const { store } = splitStore({ ...ROW, status: "draft" });
    const result = await resolveWith(store);
    expect(result).toMatchObject({ kind: "forbidden", status: 403 });
    expect(store.goingFn).not.toHaveBeenCalled();
  });

  it("keeps the combined read for moderator review", async () => {
    const { store, going } = splitStore(ROW);
    // Release the fake decorative reads; the review never calls goingFn.
    going.resolve({} as PublicEvent);
    const reviewed = { ...ROW, goingCount: 2, goingOccupancy: 2 } as PublicEvent;
    store.getReviewEventFn = vi.fn(async () => reviewed);
    const result = await resolveKitEventDetail({
      key: KEY,
      search: "?review=1",
      path: `/e/${KEY}`,
      env: { APP_URL } as unknown as Env,
      session: {
        status: "authenticated",
        session: { userId: "1", username: "mod", avatar: null, member: true, moderator: true },
      },
      joinResult: null,
      setHeaders: () => {},
      store,
    });
    expect(store.getEventRowFn).not.toHaveBeenCalled();
    expect(store.goingFn).not.toHaveBeenCalled();
    expect(result.kind).toBe("ok");
  });
});
