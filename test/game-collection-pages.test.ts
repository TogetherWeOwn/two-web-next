import { describe, expect, it } from "vitest";
import { gameGenreLinks } from "../src/games/collection-pages";

const on = {
  IGDB_GAMES_ENABLED: "true",
  GAMES_INDEX_ENABLED: "true",
  GAMES_FILTERS_ENABLED: "true",
  GAMES_COLLECTIONS_ENABLED: "true",
};

describe("gameGenreLinks", () => {
  it("links only allowlisted genres the game's catalog row has", () => {
    // The Game Data API shows Pinball, but the catalog row (what /games?genre= filters) lacks it.
    expect(
      gameGenreLinks(on, ["Adventure", "Pinball", "Unlisted"], ["Adventure", "Unlisted"]),
    ).toEqual([
      { genre: "Adventure", href: "/games?genre=Adventure" },
      { genre: "Pinball", href: null },
      { genre: "Unlisted", href: null },
    ]);
  });

  it("returns null while any collection flag is off", () => {
    for (const flag of Object.keys(on)) {
      expect(gameGenreLinks({ ...on, [flag]: "false" }, ["Adventure"], ["Adventure"])).toBeNull();
    }
  });
});
