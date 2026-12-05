import { expect, it } from "vitest";
import { dealsJsonLd, gameJsonLd } from "../src/games/catalog-seo";

const AFFILIATE = "https://affiliate.example/click?u=https%3A%2F%2Fstore.example%2Fp%2F1&tag=two";
const MERCHANT = "https://steam.example/app/2";
const deal = (id: string, slug: string, store: string, href: string, sponsored: boolean) => ({
  id,
  game: slug,
  slug,
  coverUrl: null,
  store,
  href,
  sponsored,
  amount: 9.99,
  currency: "USD",
  validUntil: "2026-12-10T00:00:00.000Z",
});
const deals = [
  deal("a", "hades", "Humble Bundle", AFFILIATE, true),
  deal("b", "hades", "Steam", MERCHANT, false),
];

// Every schema.org Offer's url, in document order.
const offerUrls = (json: string): (string | undefined)[] => {
  const urls: (string | undefined)[] = [];
  JSON.parse(json, (_key, value) => {
    if (value?.["@type"] === "Offer") urls.push(value.url);
    return value;
  });
  return urls;
};

it("keeps sponsored affiliate URLs out of the Deals JSON-LD", () => {
  const json = dealsJsonLd("https://two.test/deals", deals as never, true);
  expect(json).not.toContain("affiliate.example");
  expect(offerUrls(json)).toEqual(["https://two.test/games/hades", MERCHANT]);
});

it("omits the sponsored offer URL when game pages are off", () => {
  const json = dealsJsonLd("https://two.test/deals", deals as never, false);
  expect(json).not.toContain("affiliate.example");
  expect(offerUrls(json)).toEqual([undefined, MERCHANT]);
});

it("keeps sponsored affiliate URLs out of the game JSON-LD", () => {
  const game = JSON.parse('{"name":"Hades","genres":[],"platforms":[]}');
  const json = gameJsonLd("https://two.test/games/hades", game, deals as never, null);
  expect(json).not.toContain("affiliate.example");
  expect(offerUrls(json)).toEqual(["https://two.test/games/hades", MERCHANT]);
});
