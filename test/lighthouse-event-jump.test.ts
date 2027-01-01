import { describe, expect, it } from "vitest";
import { fixtureEnvForRequest } from "../ci/lighthouse-fixture";
import { fixtureKey } from "../ci/lighthouse-paths";
import type { Db } from "../src/db/index";
import { rankUpcoming } from "../src/events/reads";

describe("lighthouse event jump", () => {
  it("ranks the fixture card first with no predecessors", async () => {
    const env = fixtureEnvForRequest(Date.now());
    await expect(rankUpcoming(env.ADMIN_DB as Db, fixtureKey, new Date())).resolves.toBe(0);
  });
});
