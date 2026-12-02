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
        timeToBeat: { ...cachedGame.details.timeToBeat, main: 5_400 },
      },
    });
    expect(html).toContain("Time to beat");
    expect(html).toContain("1.5 hours");
    expect(html).toContain("10 IGDB submissions");
    expect(html).toContain("Fantasy Violence");
    expect(html).toContain("Deluxe Edition");
    expect(html).toContain("https://game.example/");
  } finally {
    cleanup();
  }
});
