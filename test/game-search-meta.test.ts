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
    description: "Hades from $19.99 at GOG. Compare 3 verified store offers for PC, Switch, PS5.",
  });
});

it("falls back to the largest currency group, then to the summary without offers", () => {
  const eur = gameSearchMeta({ ...game, platforms: [] }, [offer("Humble", 9, "EUR")]);
  expect(eur.description).toBe("Hades from €9.00 at Humble. Compare 1 verified store offer.");
  const long = { ...game, summary: "word ".repeat(60) };
  const plain = gameSearchMeta(long, []);
  expect(plain.title).toBe("Hades");
  expect(plain.description.length).toBeLessThanOrEqual(155);
  expect(plain.description).toMatch(/^Hades · word word .* word…$/);
});
