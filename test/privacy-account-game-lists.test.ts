import { describe, expect, it } from "vitest";
import { POLICY_MARKDOWN } from "../src/privacy-content";

describe("privacy policy account game lists", () => {
  it("discloses the lists, saved editions, cookies, visibility and retention", () => {
    for (const disclosure of [
      "wishlist and ignore list",
      "saved game editions",
      "365 days",
      "private account data",
      "Community rankings",
      "Ignore entries have no inactivity expiry",
      "website data is deleted",
    ]) {
      expect(POLICY_MARKDOWN).toContain(disclosure);
    }
  });
});
