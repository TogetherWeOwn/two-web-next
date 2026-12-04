import { describe, expect, it } from "vitest";
import { matchSubscriptionTitles } from "../bin/refresh-game-subscriptions";

describe("game subscription title matching", () => {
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
});
