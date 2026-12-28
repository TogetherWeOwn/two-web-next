import { describe, expect, it } from "vitest";
import {
  CROSSPLAY_GAMES,
  CROSSPLAY_PATH,
  type CrossplayGame,
  crossplayCache,
  crossplayResults,
} from "../src/crossplay";
import { PAGE_DESCRIPTIONS } from "../src/seo";
import { crossplayJsonLd } from "../src/seo-json-ld";

const find = (query: string) => crossplayResults(new URLSearchParams(query));

describe("crossplay catalog", () => {
  it("searches names and aliases and intersects the combined platform, mode, and size filters", () => {
    expect(find("q=  HELLDIVERS　II  ").results.map(({ slug }) => slug)).toEqual(["helldivers-2"]);
    expect(
      find("q=galactic&platforms=xbox-pc&mode=coop&size=4").results.map(({ slug }) => slug),
    ).toEqual(["deep-rock-galactic"]);
    expect(find("platforms=all&mode=coop&size=4").results.map(({ slug }) => slug)).toEqual([
      "helldivers-2",
      "sea-of-thieves",
      "warframe",
    ]);
    expect(find("q=takes&mode=pvp").results).toEqual([]);
    expect(find("platforms=all&size=2").results).toEqual([]);
  });

  it("keeps the chosen game visible and explains when the party will not fit", () => {
    const drg = find("game=deep-rock-galactic&platforms=ps5-xbox").results[0];
    expect(drg?.platformAnswer).toBe("No · PS5 + Xbox Series X|S");
    expect(drg?.href).toBe(`${CROSSPLAY_PATH}?game=deep-rock-galactic&platforms=ps5-xbox`);
    expect(find("game=it-takes-two&platforms=pc&size=3&mode=pvp").results[0]).toMatchObject({
      platformAnswer: "Yes · PC",
      sizeAnswer: "This mode supports up to 2 players.",
      modeAnswer: "The listed mode differs from your filter.",
    });
    expect(find("q=fortnite&platforms=all&size=2&mode=coop").results[0]).toMatchObject({
      sizeAnswer: "Choose at least 3 players for these platforms.",
      modeAnswer: "The listed mode differs from your filter.",
    });
  });

  it("prefers an exact title over another game's alias when changing platforms", () => {
    const orbit: CrossplayGame = {
      slug: "orbit",
      title: "Orbit",
      mode: "coop",
      activity: "Missions",
      maxSquad: 4,
      pools: [{ platforms: ["pc"] }, { platforms: ["xbox"] }],
      note: "",
      sources: [],
    };
    const online: CrossplayGame = {
      ...orbit,
      slug: "orbit-online",
      title: "Orbit Online",
      aliases: ["Orbit"],
      pools: [{ platforms: ["pc", "xbox"] }],
    };

    for (const catalog of [
      [online, orbit],
      [orbit, online],
    ]) {
      const { filters } = crossplayResults(new URLSearchParams("game=orbit&platforms=pc"), catalog);
      const params = new URLSearchParams({ q: filters.query, platforms: "xbox-pc" });
      expect(crossplayResults(params, catalog)).toMatchObject({
        selected: true,
        results: [{ slug: "orbit", platformAnswer: "No · Xbox Series X|S + PC" }],
      });
    }
  });

  it("qualifies PC matches when crossplay depends on the edition", () => {
    const drg = find("game=deep-rock-galactic&platforms=xbox-pc").results[0];
    expect(drg?.platformAnswer).toBe("Yes · Xbox Series X|S + PC (Microsoft Store PC only)");
    expect(drg?.partyPools).toBe("PC (Microsoft Store) + Xbox Series X|S / PC (Steam) / PS5");
    expect(find("q=DRG&platforms=pc").results[0]?.platformAnswer).toBe(
      "Yes · PC (same PC edition only)",
    );
    expect(find("q=DRG&platforms=xbox").results[0]?.platformAnswer).toBe("Yes · Xbox Series X|S");
  });

  it("keeps search text out of shared caches", () => {
    expect(crossplayCache(new URLSearchParams("q=fortnite"))).toBe("private, no-store");
    expect(crossplayCache(new URLSearchParams("q="))).toBe("public, max-age=3600");
    expect(crossplayCache(new URLSearchParams("game=fortnite"))).toBe("public, max-age=3600");
  });

  it("bounds search, accepts only known filters, and supports a replacement catalog", () => {
    expect(find("q=unknown%40example.test")).toMatchObject({ filters: { query: "" }, results: [] });
    expect(find("game=missing").results).toEqual([]);
    expect(find("platforms=constructor&size=100&mode=__proto__").results).toHaveLength(
      CROSSPLAY_GAMES.length,
    );
    expect(crossplayResults(new URLSearchParams(), []).results).toEqual([]);
    expect(PAGE_DESCRIPTIONS.crossplay.length).toBeGreaterThanOrEqual(120);
    expect(PAGE_DESCRIPTIONS.crossplay.length).toBeLessThanOrEqual(155);
  });
});

it("gives the utility a stable canonical identity and publisher", () => {
  const origin = "https://togetherweown.com";
  expect(JSON.parse(crossplayJsonLd(origin))).toMatchObject({
    "@type": "WebApplication",
    url: `${origin}${CROSSPLAY_PATH}`,
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Any",
    isAccessibleForFree: true,
    publisher: { "@id": `${origin}/#organization` },
  });
});
