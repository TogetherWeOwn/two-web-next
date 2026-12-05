import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const source = resolve("app");
const { withKitOfflineBrowser } = await import("../app/ci/kit-offline-browser.mjs");
const sha = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(sha, process.env.SOURCE_SHA);
const updated = process.env.PHASE === "after";
const output = resolve("artifacts");
await mkdir(output, { recursive: true });
const states = {
  populated: "",
  "offers-unavailable": "?fixture=offers-unavailable",
  "filtered-empty": "?fixture=filtered-empty&platform=Linux",
  "catalog-empty": "?fixture=catalog-empty",
};
const viewports = [
  { width: 1280, height: 800, name: "desktop" },
  { width: 390, height: 844, name: "mobile" },
];

const page = await readFile(resolve(source, "web/src/routes/games/+page.svelte"), "utf8");
const pageServer = `
  import { parseGamesQuery } from "../../../../src/games/browse-filters";
  import { gamesFilterForm } from "../../../../src/games/browse-form";

  const first = {
    slug: "glass-harbor", name: "Glass Harbor", coverUrl: "/icons/icon-512.png",
    releaseDate: "2026-11-25", genres: ["Adventure"], platforms: ["PC"],
    community: { owned: 25 }, priceUsdCents: 799,
  };
  const second = {
    slug: "driftline", name: "Driftline", coverUrl: null,
    releaseDate: "2026-11-28", genres: ["Racing"], platforms: ["PC"],
    community: null, priceUsdCents: 1499,
  };
  const featured = {
    ...first, store: "Steam", price: "USD 7.99", regularPrice: "USD 39.99",
    recentLow: true, free: false,
  };
  const discount = {
    ...second, store: "Steam", price: "USD 14.99", regularPrice: "USD 29.99",
    recentLow: false, free: false,
  };
  const upcoming = { ...second, slug: "northbound", name: "Northbound", releaseDate: "2027-01-03" };
  const free = {
    ...discount, slug: "pocket-garden", name: "Pocket Garden", regularPrice: "USD 9.99",
    price: "USD 0.00", free: true,
  };

  export function load({ url }) {
    const state = url.searchParams.get("fixture") ?? "populated";
    const populated = state === "populated" || state === "offers-unavailable";
    const withOffers = state === "populated";
    const query = parseGamesQuery(url.searchParams, true);
    return {
      games: populated ? [first, second] : [], sort: "popular", page: 1,
      preset: null, rank: null, nextHref: null, prevHref: null, collection: null,
      canonical: "https://togetherweown.com/games", filters: gamesFilterForm(query, true, "popular"),
      sorts: [
        { value: "popular", label: "Popular", href: "/games", current: true },
        { value: "release", label: "Newest", href: "/games?sort=release", current: false },
        { value: "name", label: "A–Z", href: "/games?sort=name", current: false },
      ],
      discovery: state === "filtered-empty" ? null : {
        featured: withOffers ? featured : null, best: withOffers ? [discount] : [],
        lows: withOffers ? [featured] : [], upcoming: populated ? [upcoming] : [],
        recent: populated ? [second] : [], free: withOffers ? [free] : [],
      },
    };
  }
`;

await withKitOfflineBrowser({ source, page, pageServer, searches: Object.values(states) }, async ({ page, open }) => {
  for (const [state, search] of Object.entries(states)) {
    await open(search);
    assert.equal(await page.getByRole("heading", { level: 1, name: "Games" }).count(), 1);
    const featured = page.getByRole("heading", { level: 2, name: "Featured deal", exact: true });
    assert.equal(await featured.count(), Number(updated && state === "populated"));
    if (state === "filtered-empty") {
      assert.equal(await page.getByText("No games match these filters.").count(), 1);
    }
    if (state === "catalog-empty") {
      assert.equal(await page.getByText("No games are listed yet.").count(), 1);
    }
    for (const { width, height, name } of viewports) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready);
      const pageWidth = await page.locator("html").evaluate((html) => html.scrollWidth);
      assert.ok(pageWidth <= width, `${state}: horizontal overflow at ${name} width`);
      const path = resolve(output, `${state}-${name}.png`);
      await page.screenshot({ path, fullPage: true, animations: "disabled", caret: "hide" });
    }
  }
});
await writeFile(resolve(output, "source.json"), `${JSON.stringify({ sha, states, viewports }, null, 2)}\n`);
