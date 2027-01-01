import { describe, expect, it } from "vitest";
import { POLICY_MARKDOWN } from "../src/privacy-content";

const lineStarting = (opening: string) =>
  POLICY_MARKDOWN.split("\n").find((line) => line.startsWith(opening));
const gameListRetention = lineStarting("- Wishlist entries and saved game editions");

describe("privacy policy account game lists", () => {
  it("discloses the lists, saved editions, cookies, visibility and retention", () => {
    for (const disclosure of [
      "wishlist and ignore list",
      "saved game editions",
      "365 days",
      "private account data",
      "Community rankings",
    ]) {
      expect(POLICY_MARKDOWN).toContain(disclosure);
    }
  });

  it("discloses removal and website data deletion in the game-list retention paragraph", () => {
    expect(gameListRetention).toContain(
      "Website data deletion removes your account's wishlist entries, ignore entries and saved editions.",
    );
    expect(gameListRetention).toContain("You can remove these entries yourself.");
    expect(gameListRetention).toContain("Ignore entries have no inactivity expiry.");
  });

  it("conditions game-list removal on enabled cleanup and all three 12-month rules", () => {
    expect(gameListRetention?.split(". ")[0]).toBe(
      "- Wishlist entries and saved game editions are eligible for automatic removal only when " +
        "inactivity cleanup is enabled, you have gone more than 12 months without signing in, " +
        "sign-in recording has been verified without interruption for more than 12 months, " +
        "and the entry was saved more than 12 months ago",
    );
  });

  it("explains how to remove browser-only editions in both retention and deletion", () => {
    expect(gameListRetention).toContain(
      "For editions saved only in your browser, clear this site's cookies in your browser settings.",
    );
    expect(lineStarting("Website deletion covers")).toContain(
      "Editions saved only in your browser stay there after website data deletion. To remove them, clear this site's cookies in your browser settings.",
    );
  });

  it("states the minimum and rounding for public Community counts", () => {
    expect(lineStarting("Public game and deal pages")).toContain(
      "We show a count only when it represents at least 10 members and round it down to the nearest multiple of 5.",
    );
  });
});
