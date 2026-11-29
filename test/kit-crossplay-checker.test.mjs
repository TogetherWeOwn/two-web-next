import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compileKitFixture } from "../ci/kit-hydration-harness.mjs";
import { load } from "../web/src/routes/tools/crossplay-checker/+page.server";

it("renders the Kit checker title, metadata, filters, and selected answer before hydration", async () => {
  const fixture = fileURLToPath(
    new URL("../web/src/routes/tools/crossplay-checker/+page.svelte", import.meta.url),
  );
  const { renderFixture } = await compileKitFixture({ fixture, ssrOnly: true });
  const url = new URL(
    "https://next.example.test/tools/crossplay-checker?game=helldivers-2&platforms=all",
  );
  const data = load({ url, setHeaders() {} });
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
