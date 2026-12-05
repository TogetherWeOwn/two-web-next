import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { mdTerms, renderTerms, TERMS_HTML } from "../src/ai-friendly/terms";

it("renders the complete unpublished V2 with the same version and effective date in both formats", () => {
  const source = readFileSync(new URL("../content/terms-of-use-v2.md", import.meta.url), "utf8");
  const { html, markdown } = renderTerms(source, "2099-01-15");
  const versionLine = "Version 2 — Effective 2099-01-15";
  const licence =
    "For game ratings and reviews, that licence is narrower: it lets TWO Gaming LLC show your rating and review on TWO's own website, without your name, for as long as you keep it there. We do not sell your reviews, license them to others or use them in advertising, and the licence ends when you delete the review.";

  expect(html.split("\n")[0]).toBe(`<p>${versionLine}</p>`);
  expect(markdown.split("\n")[2]).toBe(versionLine);
  expect(html.match(/<h2>\d+\. /g)).toHaveLength(14);
  expect(markdown.match(/^### \d+\. /gm)).toHaveLength(14);
  expect(html).toContain('<a href="/privacy">Privacy Policy</a>');

  for (const rendered of [html, markdown]) {
    expect(rendered).toContain(`for as long as it stays on the Service. ${licence} You confirm`);
    expect(rendered).toContain("Version 2 adds a narrower licence for optional game ratings");
  }

  for (const published of [TERMS_HTML, mdTerms("https://togetherweown.com")]) {
    expect(published).not.toContain("Version 2 — Effective");
    expect(published).not.toContain(licence);
  }
});
