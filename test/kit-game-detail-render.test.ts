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

it("renders the review section with the member's own review and report controls", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/routes/games/[slug]/+page.svelte",
  );
  try {
    const [game] = catalogPayloads;
    const review = { id: "r1", rating: 5, body: "Great", createdAt: "2026-11-20T00:00:00Z" };
    const own = { id: "r2", rating: 4, body: "Mine <b>", status: "pending" };
    const page = (writer: boolean, mine = writer ? own : null) =>
      renderPage({
        ...game.expected,
        canonical: `https://example.test${game.path}`,
        jsonLd: "{}",
        reviewNotice: "Review saved.",
        reviews: {
          score: { average: 4.5, count: 3 },
          reviews: [review],
          writer,
          own: mine,
        },
      });
    const html = page(true);
    for (const part of [
      "4.5 out of 5 from 3 member reviews",
      '<p role="status" class="review-notice svelte-',
      "Review saved.</p>",
      'action="/game-reviews/example-game/form"',
      'value="4" required="" checked=""',
      "Mine &lt;b>",
      "Waiting for a moderator",
      'role="img" aria-label="5 out of 5"',
      'name="review" value="r1"',
      '<select id="reason-r1" name="reason" required=""><option value="">Choose a reason</option>',
      "Delete permanently",
    ])
      expect(html).toContain(part);
    const first = page(true, null);
    expect(first).toContain("Publish review");
    expect(first).not.toContain("Delete permanently");
    const guest = page(false);
    expect(guest).toContain("Sign in as a server member to rate this game.");
    expect(guest).not.toMatch(/<form|Mine/);
  } finally {
    cleanup();
  }
});
