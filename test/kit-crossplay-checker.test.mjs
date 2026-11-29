import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compileKitFixture } from "../ci/kit-hydration-harness.mjs";
import { CROSSPLAY_FILTERS, CROSSPLAY_PATH, crossplayResults } from "../src/crossplay";
import { CROSSPLAY_ORIGIN, canonicalUrl } from "../src/seo";
import { crossplayJsonLd } from "../src/seo-json-ld";

it("renders the Kit checker title, metadata, filters, and selected answer before hydration", async () => {
  const fixture = fileURLToPath(
    new URL("../web/src/routes/tools/crossplay-checker/+page.svelte", import.meta.url),
  );
  const { renderFixture } = await compileKitFixture({ fixture, ssrOnly: true });
  const data = {
    ...crossplayResults(new URLSearchParams("game=helldivers-2&platforms=all")),
    filterOptions: CROSSPLAY_FILTERS,
    canonical: canonicalUrl(CROSSPLAY_ORIGIN, CROSSPLAY_PATH),
    jsonLd: crossplayJsonLd(CROSSPLAY_ORIGIN),
  };
  const { head, body } = renderFixture({ data });
  expect(head).toContain("<title>PS5, Xbox &amp; PC Crossplay Checker — Together We Own</title>");
  expect(head).toContain(
    'rel="canonical" href="https://togetherweown.com/tools/crossplay-checker"',
  );
  expect(head).toContain('name="twitter:card" content="summary_large_image"');
  expect(head).toContain('property="og:image" content="https://togetherweown.com/og-1200x630.png"');
  expect(head).toContain('href="/tools/crossplay-checker.md"');
  expect(body).toContain('name="platforms"');
  expect(body).toContain("Yes · Crossplay (PS5 · Xbox · PC)");
  expect(body).toContain('"@type":"WebApplication"');
  expect(body).not.toMatch(/Sunday Squad|1998|<script\s+src=/);
});
