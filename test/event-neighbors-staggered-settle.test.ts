import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/index";
import { memberQueryPermit, memberReadResponse } from "../src/member-reads";
import { getEventNeighbors } from "../src/events/reads";

function staggeredDb(delayMs = 50): Db {
  let limits = 0;
  const chainable = {
    from() {
      return chainable;
    },
    where() {
      return chainable;
    },
    orderBy() {
      return chainable;
    },
    limit() {
      limits += 1;
      memberQueryPermit();
      if (limits === 1) return Promise.reject(new Error("previous down"));
      return new Promise<never[]>((resolve) => setTimeout(() => resolve([]), delayMs));
    },
  };
  return {
    select() {
      return chainable;
    },
  } as unknown as Db;
}

describe("event neighbors staggered settle", () => {
  it("fast previous-rejection plus delayed next still releases 200 with empty neighbors", async () => {
    const db = staggeredDb();
    const response = await memberReadResponse(
      { method: "GET", route: "/e/key" },
      { viewer: null, resource: "events", action: "view", route: "/e/key" },
      async () => true,
      async () => {
        const neighbors = await getEventNeighbors(db, { id: 7 }).then(
          (settled) => settled,
          () => ({ previous: null, next: null }),
        );
        const degraded = neighbors.previous === null && neighbors.next === null;
        return new Response(degraded ? "degraded" : "full", { status: 200 });
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("degraded");
  });
});
