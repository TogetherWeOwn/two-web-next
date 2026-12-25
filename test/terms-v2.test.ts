import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { mdTerms, renderTerms, TERMS_HTML } from "../src/ai-friendly/terms";

it("renders the complete unpublished V2 with the same date in both formats and the version only as a marker", () => {
  const source = readFileSync(new URL("../content/terms-of-use-v2.md", import.meta.url), "utf8");
  const { html, markdown, version } = renderTerms(source, "January 15, 2099");
  const dateLine = "Last updated: January 15, 2099";
  const licence =
    "For game ratings and reviews, that licence is narrower: it lets TWO Gaming LLC show your rating and review on TWO's own website, without your name, for as long as you keep it there. We do not sell your reviews, license them to others or use them in advertising, and the licence ends when you delete the review.";

  expect(html.split("\n")[1]).toBe(`<p class="policy-date">${dateLine}</p>`);
  expect(markdown.split("\n")[2]).toBe(dateLine);
  expect(version).toBe("2");
  expect(markdown.endsWith("\n<!-- two-terms-version: 2 -->")).toBe(true);
  expect(html).not.toContain("two-terms-version");
  expect(html.match(/<h2 id="[a-z-]+">\d+\. /g)).toHaveLength(14);
  expect(markdown.match(/^## \d+\. /gm)).toHaveLength(14);
  expect(html).toContain('<a href="/privacy">Privacy Policy</a>');

  for (const rendered of [html, markdown]) {
    expect(rendered).toContain(`for as long as it stays on the Service. ${licence} You confirm`);
  }

  for (const published of [TERMS_HTML, mdTerms("https://togetherweown.com")]) {
    expect(published).not.toContain("two-terms-version: 2");
    expect(published).not.toContain(licence);
  }
});
