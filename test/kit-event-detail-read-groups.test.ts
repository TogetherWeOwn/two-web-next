// Reads waiting together on one client share a bound transaction (#3227). Each
// fake read records when it is issued and stays pending until released, so
// "one group" means every read was issued before any of them settled.
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import type { KitRequestSession } from "../src/kit-session";
import { resolveKitEventDetail, type KitEventDetailStore } from "../src/events/kit-detail";
import type { PublicEvent, PublicEventRow } from "../src/events/reads";

const APP_URL = "https://next.example.test";
const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MEMBER_ID = "100000000000000001";

const ROW = {
  id: 7,
  icsSequence: 4n,
  eventKey: KEY,
  title: "Chess night",
  startsAt: new Date("2030-01-10T20:00:00Z"),
  endsAt: new Date("2030-01-10T22:00:00Z"),
  timezone: "UTC",
  location: "The lobby",
  capacity: 10,
  status: "published",
  rsvpOpen: true,
} as unknown as PublicEventRow;

const GUEST: KitRequestSession = { status: "authenticated", session: null };
const MEMBER: KitRequestSession = {
  status: "authenticated",
  session: { userId: MEMBER_ID, username: "member", avatar: null, member: true, moderator: false },
};

const READS = ["going", "neighbors", "related", "series", "attendees", "waitlist", "rsvp"] as const;
type ReadName = (typeof READS)[number];

function gate() {
  let release!: () => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    release = res;
    fail = rej;
  });
  // A test may fail a read before the resolver observes it.
  promise.catch(() => {});
  return { promise, release, fail };
}

function splitStore(row: PublicEventRow) {
  const issued: string[] = [];
  const settled: string[] = [];
  const gates = Object.fromEntries(READS.map((name) => [name, gate()])) as Record<
    ReadName,
    ReturnType<typeof gate>
  >;
  const read = <T>(name: ReadName, value: T): Promise<T> => {
    issued.push(name);
    return gates[name].promise.finally(() => settled.push(name)).then(() => value);
  };
  const store: KitEventDetailStore = {
    dbForFn: async () => ({}) as Db,
    // The combined read works, so a resolver that ignores the split still
    // renders: the order assertions are what fail on main.
    getEventFn: vi.fn(async () => {
      issued.push("row+going");
      return { ...row, goingCount: 3, goingOccupancy: 4 } as PublicEvent;
    }),
    getEventRowFn: vi.fn(async () => {
      issued.push("row");
      return row;
    }),
    goingFn: vi.fn((_db: Db, counted: PublicEventRow) =>
      read("going", { ...counted, goingCount: 3, goingOccupancy: 4 } as PublicEvent),
    ),
    neighborsFn: vi.fn(() => read("neighbors", { previous: null, next: null })),
    relatedFn: vi.fn(() => read("related", [])),
    seriesFn: vi.fn(() => read("series", null)),
    attendeesFn: vi.fn(() => read("attendees", [])),
    viewerRsvpFn: vi.fn(() => read("rsvp", null)),
    waitlistFn: vi.fn(() => read("waitlist", null)),
    suggestionsFn: async () => [],
  };
  const releaseAll = () => {
    for (const name of READS) gates[name].release();
  };
  return { store, issued, settled, gates, releaseAll };
}

function resolveWith(store: KitEventDetailStore, session = GUEST, search = "") {
  return resolveKitEventDetail({
    key: KEY,
    search,
    path: `/e/${KEY}`,
    env: { APP_URL } as unknown as Env,
    session,
    joinResult: null,
    setHeaders: () => {},
    store,
  });
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function quiet() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  return {
    warn,
    restore: () => {
      warn.mockRestore();
      error.mockRestore();
    },
  };
}

describe("event detail database groups", () => {
  it("issues a guest page's counts in one group, behind the fail-open neighbors read", async () => {
    const { store, issued, settled, releaseAll } = splitStore(ROW);
    const outcome = resolveWith(store);
    await tick();
    expect(issued).toEqual(["row", "neighbors", "related", "series", "going"]);
    expect(settled).toEqual([]);
    releaseAll();
    const result = await outcome;
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("unreachable");
    expect(result.model).toMatchObject({ goingCount: 3, goingOccupancy: 4 });
    expect(store.getEventFn).not.toHaveBeenCalled();
  });

  it("issues a member's counts before the roster, in the same group", async () => {
    const { store, issued, settled, releaseAll } = splitStore(ROW);
    const outcome = resolveWith(store, MEMBER);
    await tick();
    expect(issued).toEqual([
      "row",
      "neighbors",
      "related",
      "series",
      "going",
      "attendees",
      "waitlist",
      "rsvp",
    ]);
    expect(settled).toEqual([]);
    releaseAll();
    expect((await outcome).kind).toBe("ok");
  });

  it("issues a cancelled page's alternatives, next date and counts together", async () => {
    const { store, issued, settled, releaseAll } = splitStore({
      ...ROW,
      status: "cancelled",
    });
    const outcome = resolveWith(store);
    await tick();
    expect(issued).toEqual(["row", "related", "series", "going"]);
    expect(settled).toEqual([]);
    releaseAll();
    const result = await outcome;
    expect(result.kind).toBe("gone");
    if (result.kind !== "gone") throw new Error("unreachable");
    expect(result.model.existingResponses).toBe(3);
  });

  it.each([
    ["published", GUEST],
    ["published", MEMBER],
    ["cancelled", GUEST],
  ] as const)(
    "answers a %s page's failed counts with 503 only after every started read settles (%#)",
    async (status, session) => {
      const console = quiet();
      try {
        const { store, issued, settled, gates, releaseAll } = splitStore({
          ...ROW,
          status,
        } as PublicEventRow);
        let done = false;
        const outcome = resolveWith(store, session).finally(() => {
          done = true;
        });
        await tick();
        gates.going.fail(Object.assign(new Error("counts down"), { status: 503 }));
        await tick();
        // The other reads are still in flight, so no outcome yet.
        expect(done).toBe(false);
        releaseAll();
        expect(await outcome).toMatchObject({ kind: "unavailable", status: 503 });
        expect([...settled].sort()).toEqual([...issued.filter((name) => name !== "row")].sort());
        // The outage answers before any decorative read's own warning.
        expect(console.warn).not.toHaveBeenCalled();
      } finally {
        console.restore();
      }
    },
  );

  it.each(["published", "cancelled"])(
    "answers 503 when the %s page's count read throws synchronously",
    async (status) => {
      const console = quiet();
      try {
        const { store, releaseAll } = splitStore({ ...ROW, status } as PublicEventRow);
        store.goingFn = vi.fn(() => {
          throw Object.assign(new Error("counts down"), { status: 503 });
        });
        releaseAll();
        expect(await resolveWith(store)).toMatchObject({ kind: "unavailable", status: 503 });
      } finally {
        console.restore();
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
    const { store, releaseAll } = splitStore(ROW);
    releaseAll();
    store.getReviewEventFn = vi.fn(async () => ({ ...ROW, goingCount: 2, goingOccupancy: 2 }));
    const moderator = { ...MEMBER.session!, moderator: true };
    const session: KitRequestSession = { status: "authenticated", session: moderator };
    const result = await resolveWith(store, session, "?review=1");
    expect(store.getEventRowFn).not.toHaveBeenCalled();
    expect(store.goingFn).not.toHaveBeenCalled();
    expect(result.kind).toBe("ok");
  });
});
