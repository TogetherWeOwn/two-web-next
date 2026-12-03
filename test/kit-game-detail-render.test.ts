import { expect, it } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { cachedGame } from "./fixtures/igdb";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

it("renders cached IGDB game details and time-to-beat submissions", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const html = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      jsonLd: "{}",
      details: {
        ...cachedGame.details,
        screenshots: [{ image_id: "sc1234", width: 1024, height: 768 }],
        artworks: [{ image_id: "ar1234", width: 1024, height: 768 }],
        timeToBeat: { ...cachedGame.details.timeToBeat, main: 5_400 },
      },
    });
    expect(html).toContain("Time to beat");
    expect(html).toContain("1.5 hours");
    expect(html).toContain("10 IGDB submissions");
    expect(html).toContain("Fantasy Violence");
    expect(html).toContain("Deluxe Edition");
    expect(html).toContain("https://game.example/");
    for (const id of ["sc1234", "ar1234"]) {
      expect(html).toContain(`src="/igdb-images/t_screenshot_med/${id}.jpg"`);
      expect(html).toContain(`href="/igdb-images/t_1080p/${id}.jpg"`);
    }
  } finally {
    cleanup();
  }
});

it("opens the Global section for ranks alone and shows Community ranks as tiers", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const rank = {
      source: "Steam Charts",
      url: "https://store.steampowered.com/charts/mostplayed",
    };
    const html = renderPage({
      ...game.expected,
      canonical: `https://example.test${game.path}`,
      jsonLd: "{}",
      community: {},
      ranks: {
        global: [
          { key: "rank_steam_most_played", label: "Steam Most Played", rank: 1234, ...rank },
        ],
        community: [
          {
            key: "rank_community_most_wanted",
            label: "Most wanted",
            source: "Together We Own wishlists",
            tier: 250,
          },
        ],
      },
    });
    expect(html).toContain('id="game-worldwide"');
    expect(html).toContain("#1,234");
    expect(html).toContain(`<a href="${rank.url}" rel="noreferrer">Steam Charts</a>`);
    expect(html).toContain("Community ranks");
    expect(html).toContain("Top 250 · Together We Own wishlists");
  } finally {
    cleanup();
  }
});
