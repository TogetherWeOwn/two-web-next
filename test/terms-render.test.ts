import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { renderTerms } from "../src/ai-friendly/terms";

const approvedLicence =
  "For game ratings and reviews, that licence is narrower: it lets TWO Gaming LLC show your rating and review on TWO's own website, without your name, for as long as you keep it there. We do not sell your reviews, license them to others or use them in advertising, and the licence ends when you delete the review.";

it("renders the unpublished Terms in both formats with the same version and fixture date", () => {
  const source = readFileSync(new URL("../content/terms-of-use-v2.md", import.meta.url), "utf8");
  const date = "2030-01-15";
  const versionLine = `Version 2 — Effective ${date}`;
  const { html, markdown } = renderTerms(source.replace("{effective date}", date));

  expect(markdown.match(/^Version \d+ — Effective .+$/gm)).toEqual([versionLine]);
  expect(html.match(/<p>Version \d+ — Effective [^<]+<\/p>/g)).toEqual([`<p>${versionLine}</p>`]);
  expect(markdown).toContain(approvedLicence);
  expect(html).toContain(approvedLicence);
  expect(html).toContain('<a href="/privacy">Privacy Policy</a>');
  expect(html).toContain("<h2>Version history</h2>");
});

it("preserves the published Terms text and adds the approved licence in section 4", () => {
  const published = readFileSync(new URL("../content/terms-of-use.md", import.meta.url), "utf8");
  const candidate = readFileSync(new URL("../content/terms-of-use-v2.md", import.meta.url), "utf8");
  const publishedBody = published.slice(published.indexOf("### 1."));
  const candidateBody = candidate
    .slice(candidate.indexOf("### 1."))
    .split("\n### Version history\n")[0];

  expect(candidateBody).toBe(
    publishedBody.replace(
      "for as long as it stays on the Service.",
      `for as long as it stays on the Service. ${approvedLicence}`,
    ),
  );
});
