import { expect, it } from "vitest";
import { gameSearchMeta, mergeGameOffers } from "../src/games/catalog-seo";

const game = JSON.parse(
  '{"name":"Hades","summary":"Defy the god of the dead.","genres":[],"platforms":["PC","Switch","PS5","Xbox"]}',
);
const offer = (store: string, amount: number, currency = "USD") => ({
  store,
  amount,
  currency,
  href: `https://${store.toLowerCase()}.example/hades`,
});

it("leads a priced game's title and description with the lowest USD offer", () => {
  const deals = [offer("Steam", 24.99), offer("GOG", 12.5), offer("Humble", 9, "EUR")];
  // The Game Data API price replaces the same store's deal before the low is picked.
  const meta = gameSearchMeta(game, mergeGameOffers(deals as never, [offer("GOG", 19.99)]));
  expect(meta).toEqual({
    title: "Hades price & deals",
    description: "Hades from $19.99 at GOG. Compare 3 verified store offers.",
  });
});

it("shortens a long game name so the price still fits", () => {
  const long = { ...game, name: `Hades ${"Deluxe ".repeat(21)}Edition` };
  const { description } = gameSearchMeta(long, [offer("Steam", 19.99)]);
  expect(description.length).toBeLessThanOrEqual(155);
  expect(description).toMatch(
    /^Hades Deluxe .*… from \$19\.99 at Steam\. Compare 1 verified store offer\.$/,
  );
});

it("falls back to the largest currency group, then to the summary without offers", () => {
  const cad = gameSearchMeta(game, [offer("Humble", 2.345, "CAD"), offer("GOG", 9, "EUR")]);
  expect(cad.description).toBe("Hades from CAD 2.345 at Humble. Compare 2 verified store offers.");
  const long = { ...game, summary: "word ".repeat(60) };
  const plain = gameSearchMeta(long, []);
  expect(plain.title).toBe("Hades");
  expect(plain.description.length).toBeLessThanOrEqual(155);
  expect(plain.description).toMatch(/^Hades · word word .* word…$/);
  const emoji = gameSearchMeta({ ...game, summary: `${"x".repeat(145)}👍🏽🎮🎮🎮` }, []);
  expect(emoji.description).toBe(`Hades · ${"x".repeat(145)}👍🏽…`);
  const blank = gameSearchMeta({ ...game, summary: "   " }, []).description;
  expect(blank).toBe("Find verified store offers and game details for Hades on Together We Own.");
});
