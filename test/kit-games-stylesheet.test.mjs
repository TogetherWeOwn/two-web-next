import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compileKitFixture } from "../ci/kit-hydration-harness.mjs";
import { parseGamesQuery } from "../src/games/browse-filters";
import { gamesFilterForm } from "../src/games/browse-form";

const fixture = fileURLToPath(new URL("../web/src/routes/games/+page.svelte", import.meta.url));

it("keeps calendar CSS off the Games index with and without active filters", async () => {
  const { renderFixture } = await compileKitFixture({ fixture, ssrOnly: true });
  const game = {
    slug: "fixture-game",
    name: "Fixture Game",
    coverUrl: null,
    releaseDate: "2025-03-04",
    genres: ["Strategy"],
    platforms: ["Linux"],
    priceUsdCents: 499,
  };
  for (const [search, games, expected] of [
    [null, [game], "Fixture Game"],
    ["platform=Linux", [game], "Clear filters"],
    ["platform=Mac", [], "No games match these filters."],
  ]) {
    const { head, body } = renderFixture({
      data: {
        games,
        page: 1,
        sorts: [{ value: "popular", label: "Popular", href: "/games", current: true }],
        filters:
          search &&
          gamesFilterForm(parseGamesQuery(new URLSearchParams(search), true), true, "popular", []),
      },
    });
    expect(body).toContain(expected);
    expect(head).toContain('rel="stylesheet" href="/styles.css"');
    expect(head).toContain('rel="stylesheet" href="/theme.css"');
    expect(head).not.toContain("/schedule-theme.css");
  }
});
