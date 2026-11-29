// route-inventory: GET /tools/crossplay-checker
// route-inventory: GET /tools/crossplay-checker.md
import { describe, expect, it } from "vitest";
import { CROSSPLAY_MARKDOWN, CROSSPLAY_PATH } from "../src/crossplay";
import type { Env } from "../src/env";
import { requestApp } from "./helpers/fetch-app";

const origin = "https://togetherweown.com";
const env = { APP_URL: origin } as Env;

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
    expect(copy).toContain("PC (Microsoft Store) + Xbox Series X|S / PC (Steam) / PS5");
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
