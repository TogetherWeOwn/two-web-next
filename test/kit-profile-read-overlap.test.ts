// Kit profile read overlap: the bot-database stats read never waits behind a
// web-database read it does not depend on, and a failure answers only after
// every started read settles. Hermetic: deferred fakes, no database.
import { describe, expect, it } from "vitest";
import { resolveKitProfile, type KitProfileRequest } from "../src/profiles/kit";
import type { MemberStats } from "../src/profiles/stats";
import type { MemberView, ProfileStore } from "../src/profiles/store";

const ALICE = "100000000000000001";
const BOB = "100000000000000002";
const NOBODY = "100000000000000009";

const view = (id: string, games: string[]): MemberView => ({
  id,
  username: id === ALICE ? "alice" : "bob",
  avatar: null,
  bio: null,
  games,
  timezone: null,
});
const rows = new Map([
  [ALICE, view(ALICE, ["Chess", "Go"])],
  [BOB, view(BOB, ["Go"])],
]);
const STATS = { rankKey: "member" } as unknown as MemberStats;

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

// Records every read in issue order; each read waits until the test settles it.
function harness() {
  const log: string[] = [];
  const finds = new Map<string, Deferred<MemberView | null>>();
  const statsReads = new Map<string, Deferred<MemberStats | null>>();
  const store: ProfileStore = {
    find(id) {
      log.push(`find:${id}`);
      const d = deferred<MemberView | null>();
      finds.set(id, d);
      return d.promise;
    },
    save: async () => {},
  };
  const stats = (id: string) => {
    log.push(`stats:${id}`);
    const d = deferred<MemberStats | null>();
    statsReads.set(id, d);
    return d.promise;
  };
  return { log, finds, statsReads, deps: { store, stats, overlapSelfStats: true } };
}

const session = (userId: string) =>
  ({
    status: "authenticated",
    session: { userId, username: "viewer", avatar: null, member: true, moderator: false },
  }) as KitProfileRequest["session"];
const req = (viewer: string, requestedId: string): KitProfileRequest => ({
  session: session(viewer),
  requestedId,
  joinResult: null,
});

const settledFlag = (p: Promise<unknown>) => {
  const state = { settled: false };
  p.then(
    () => {
      state.settled = true;
    },
    () => {
      state.settled = true;
    },
  );
  return state;
};

describe("Kit profile reads overlap by source", () => {
  it("starts a self read's stats beside the record", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(ALICE, ALICE), h.deps);
    await flush();
    expect(h.log).toEqual([`stats:${ALICE}`, `find:${ALICE}`]);
    h.statsReads.get(ALICE)!.resolve(STATS);
    h.finds.get(ALICE)!.resolve(rows.get(ALICE)!);
    const done = await outcome;
    expect(done.kind).toBe("ok");
    if (done.kind === "ok") {
      expect(done.stats).toBe(STATS);
      expect(done.sharedGames).toEqual([]);
    }
  });

  it("issues the viewer row while another member's stats are in flight", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(BOB, ALICE), h.deps);
    await flush();
    expect(h.log).toEqual([`find:${ALICE}`]);
    h.finds.get(ALICE)!.resolve(rows.get(ALICE)!);
    await flush();
    expect(h.log).toEqual([`find:${ALICE}`, `stats:${ALICE}`, `find:${BOB}`]);
    h.finds.get(BOB)!.resolve(rows.get(BOB)!);
    h.statsReads.get(ALICE)!.resolve(STATS);
    const done = await outcome;
    expect(done.kind).toBe("ok");
    if (done.kind === "ok") {
      expect(done.stats).toBe(STATS);
      expect(done.sharedGames).toEqual(["Go"]);
    }
  });

  it("never reads another member's stats before the record exists", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(BOB, NOBODY), h.deps);
    await flush();
    h.finds.get(NOBODY)!.resolve(null);
    expect(await outcome).toEqual({ kind: "notFound" });
    expect(h.log).toEqual([`find:${NOBODY}`]);
  });

  it("answers a self read's missing record only after its stats settle", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(ALICE, ALICE), h.deps);
    const state = settledFlag(outcome);
    await flush();
    h.finds.get(ALICE)!.resolve(null);
    await flush();
    expect(state.settled).toBe(false);
    h.statsReads.get(ALICE)!.resolve(STATS);
    expect(await outcome).toEqual({ kind: "notFound" });
  });

  it.each([
    ["self record", ALICE, ALICE],
    ["viewer row", BOB, ALICE],
  ])("rethrows a failed %s only after the stats read settles", async (_label, viewer, id) => {
    const h = harness();
    const outcome = resolveKitProfile(req(viewer, id), h.deps);
    const state = settledFlag(outcome);
    await flush();
    const failing = viewer === id ? id : viewer;
    if (viewer !== id) {
      h.finds.get(id)!.resolve(rows.get(id)!);
      await flush();
    }
    const refusal = new Error("refused");
    h.finds.get(failing)!.reject(refusal);
    await flush();
    expect(state.settled).toBe(false);
    h.statsReads.get(id)!.resolve(STATS);
    await expect(outcome).rejects.toBe(refusal);
  });

  it("keeps a self read's stats behind the record when the source shares its client", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(ALICE, ALICE), { ...h.deps, overlapSelfStats: false });
    await flush();
    expect(h.log).toEqual([`find:${ALICE}`]);
    h.finds.get(ALICE)!.resolve(null);
    expect(await outcome).toEqual({ kind: "notFound" });
    expect(h.log).toEqual([`find:${ALICE}`]);
  });

  it("propagates the stats failure when stats and the viewer row both fail", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(BOB, ALICE), h.deps);
    await flush();
    h.finds.get(ALICE)!.resolve(rows.get(ALICE)!);
    await flush();
    const statsFailure = new Error("stats");
    h.finds.get(BOB)!.reject(new Error("viewer"));
    h.statsReads.get(ALICE)!.reject(statsFailure);
    await expect(outcome).rejects.toBe(statsFailure);
  });

  it("still rejects when the stats source rejects", async () => {
    const h = harness();
    const outcome = resolveKitProfile(req(ALICE, ALICE), h.deps);
    await flush();
    const failure = new Error("stats");
    h.statsReads.get(ALICE)!.reject(failure);
    h.finds.get(ALICE)!.resolve(rows.get(ALICE)!);
    await expect(outcome).rejects.toBe(failure);
  });
});
