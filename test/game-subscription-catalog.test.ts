import { describe, expect, it } from "vitest";
import { matchSubscriptionTitles } from "../bin/refresh-game-subscriptions";
import snapshot from "../src/games/subscription-catalog.json";
import { SUBSCRIPTION_SERVICES } from "../src/games/subscription-services";

describe("game subscription catalog snapshot", () => {
  it("joins punctuation and known edition variants without guessing same-name releases", () => {
    expect(
      matchSubscriptionTitles(
        [
          "Star Wars™ Battlefront™ II",
          "Dead Space™",
          "Dead Space™ (2008)",
          "Hollow Knight Voidheart Edition",
          "Hollow Knight",
          "God of War Ragnarök",
          "Dungeons & Dragons",
          "Shadow of the Tomb Raider",
        ],
        [
          "star-wars-battlefront-ii",
          "dead-space",
          "hollow-knight",
          "god-of-war-ragnarok",
          "dungeons-and-dragons",
          "tomb-raider",
        ],
      ),
    ).toEqual(["dead-space", "god-of-war-ragnarok", "hollow-knight"]);
    expect(matchSubscriptionTitles(["Game X"], ["gamex", "game-x"])).toEqual([]);
    expect(matchSubscriptionTitles(["Dead Space™"], ["dead-space"])).toEqual([]);
  });

  it("contains a dated, sorted, unique slug list for every supported service", () => {
    expect(snapshot.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(snapshot.games)).toEqual(Object.keys(SUBSCRIPTION_SERVICES));
    for (const slugs of Object.values(snapshot.games)) {
      expect(slugs.length).toBeGreaterThanOrEqual(10);
      expect(slugs).toEqual([...new Set(slugs)].sort());
      expect(slugs.every((slug) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))).toBe(true);
    }
  });
});
