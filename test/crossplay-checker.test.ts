// route-inventory: GET /tools/crossplay-checker
// route-inventory: GET /tools/crossplay-checker.md
import { describe, expect, it } from "vitest";
import {
  CROSSPLAY_GAMES,
  CROSSPLAY_MARKDOWN,
  CROSSPLAY_PATH,
  crossplayResults,
} from "../src/crossplay";
import type { Env } from "../src/env";
import { PAGE_DESCRIPTIONS } from "../src/seo";
import { requestApp } from "./helpers/fetch-app";

const origin = "https://togetherweown.com";
const env = { APP_URL: origin } as Env;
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

describe("public crossplay discovery", () => {
  it("renders a canonical SSR answer with no cookie or tracking script", async () => {
    const response = await requestApp(
      `${CROSSPLAY_PATH}?game=deep-rock-galactic&platforms=ps5-xbox`,
      {},
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await response.text();
    expect(html).toContain(`rel="canonical" href="${origin}${CROSSPLAY_PATH}"`);
    expect(html).toContain("No · PS5 + Xbox Series X|S");
    expect(html).toContain('href="/join?source=seo_tool_crossplay"');
    expect(html).not.toMatch(/Sunday Squad|1998|<script\s+src=/);
    const schema = html.match(/data-testid="crossplay-jsonld">([^<]+)<\/script>/)?.[1];
    expect(JSON.parse(schema ?? "null")).toMatchObject({
      "@type": "WebApplication",
      applicationCategory: "UtilitiesApplication",
      operatingSystem: "Any",
      isAccessibleForFree: true,
      publisher: { "@id": `${origin}/#organization` },
    });

    const miss = await requestApp(`${CROSSPLAY_PATH}?q=unknown%40example.test`, {}, env);
    expect(miss.headers.get("cache-control")).toBe("private, no-store");
    expect(await miss.text()).not.toContain("unknown@example.test");
  });

  it("serves cacheable Markdown and advertises the checker in both discovery documents", async () => {
    const markdown = await requestApp(CROSSPLAY_MARKDOWN, {}, env);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("set-cookie")).toBeNull();
    const copy = await markdown.text();
    expect(copy).toContain("PC + Xbox Series X|S / PS5");
    expect(copy).toContain(`${origin}${CROSSPLAY_PATH}?game=helldivers-2`);
    expect(copy).not.toMatch(/Sunday Squad|1998/);
    const etag = markdown.headers.get("etag");
    expect(etag).toBeTruthy();
    if (!etag) throw new Error("Missing Markdown ETag");
    const conditional = await requestApp(
      CROSSPLAY_MARKDOWN,
      { headers: { "if-none-match": etag } },
      env,
    );
    expect(conditional.status).toBe(304);
    const llms = await requestApp("/llms.txt", {}, env);
    expect(await llms.text()).toContain(`[Crossplay checker](${origin}${CROSSPLAY_PATH})`);
    const sitemap = await requestApp("/sitemap_index.xml", {}, env);
    expect(await sitemap.text()).toContain(`<loc>${origin}${CROSSPLAY_PATH}</loc>`);
  });
});
