// route-inventory: GET /privacy
// route-inventory: GET /privacy.md
// route-inventory: GET /terms
// route-inventory: GET /terms.md
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { publishedVersion } from "../ci/legal-page-version.mjs";
import { parseRenderedPage } from "../ci/rendered-page.mjs";
import { TERMS_UPDATED } from "../src/ai-friendly/terms";
import type { Env } from "../src/env";
import { POLICY_FILE, renderPolicyPage } from "../src/privacy";
import app from "./app";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const env = {
  APP_URL: "https://next.example.test",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
} as Env;
const fetchText = async (path: string) => (await app.request(path, {}, env)).text();

const isElement = (node: Node): node is Element => "tagName" in node;
const children = (node: Node): Node[] => ("childNodes" in node ? node.childNodes : []);
const attr = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;
function elements(node: Node): Element[] {
  return children(node).flatMap((child) =>
    isElement(child) ? [child, ...elements(child)] : elements(child),
  );
}
const text = (node: Node): string =>
  "value" in node ? node.value : children(node).map(text).join("");

const LEGAL_EMAIL = "legal@two.gg";
const LEGAL_LINK = `mailto:${LEGAL_EMAIL}`;

/**
 * Writes a rendered element back as Markdown, so it can be compared with the approved text.
 * The approved text has the legal address as plain text, which the page links.
 */
function inline(node: Node): string {
  if (!isElement(node)) return text(node);
  const inner = children(node).map(inline).join("");
  if (node.tagName === "strong") return `**${inner}**`;
  if (node.tagName === "code") return `\`${inner}\``;
  if (attr(node, "href") === LEGAL_LINK && inner === LEGAL_EMAIL) return inner;
  if (node.tagName === "a") return `[${inner}](${attr(node, "href")})`;
  throw new Error(`Unexpected <${node.tagName}> in the policy text`);
}
function lines(article: Element): string[] {
  return article.childNodes.filter(isElement).flatMap((block) => {
    const content = () => children(block).map(inline).join("");
    if (block.tagName === "nav" || block.tagName === "hr") return [];
    if (block.tagName === "p") return [content()];
    if (/^h[123]$/.test(block.tagName)) return [`${"#".repeat(+block.tagName[1]!)} ${content()}`];
    if (block.tagName === "ul")
      return block.childNodes
        .filter(isElement)
        .map((item) => `- ${children(item).map(inline).join("")}`);
    throw new Error(`Unexpected <${block.tagName}> in the policy`);
  });
}

const TERMS_MARKER = "\n<!-- two-terms-version: 3 -->\n";
const documents = [
  {
    path: "/privacy",
    testId: "privacy-policy",
    version: 19,
    updated: "December 27, 2026",
    // The approved file, with {date} where the publication date goes.
    approved: "33d4c80bc6fc0b77d5cb605736c23e0dd090f3607cce796d09ae5ced222e64e5",
    source: readFileSync(POLICY_FILE, "utf8"),
    sections: 10,
    legalLinks: [{ section: "10. Contact us", inside: "strong" }],
  },
  {
    path: "/terms",
    testId: "terms-of-use",
    version: 3,
    updated: TERMS_UPDATED,
    approved: "2d367ebcd3597dc1b1765765dc960b78d140c6f37350f504cb91c5dedc9c2810",
    source: readFileSync("content/terms-of-use.md", "utf8")
      .replace(TERMS_MARKER, "")
      .replace("{date}", TERMS_UPDATED),
    sections: 14,
    legalLinks: [
      { section: "8. Our content and copyright notices", inside: "p" },
      { section: "14. General and contact", inside: "p" },
    ],
  },
] as const;

describe.each(documents)("$path", (document) => {
  const { path, testId, version, approved, source, sections, legalLinks } = document;
  const open = async () => {
    const page = elements(parseRenderedPage(await fetchText(path)));
    const article = page.find((element) => attr(element, "data-testid") === testId)!;
    const inside = elements(article);
    const headings = inside.filter(({ tagName }) => /^h[1-6]$/.test(tagName));
    const contents = inside.find(({ tagName }) => tagName === "nav")!;
    return { page, article, inside, headings, contents };
  };

  it("keeps the approved text, with only the date filled in", () => {
    const template = source.replace(`Last updated: ${document.updated}`, "Last updated: {date}");
    expect(createHash("sha256").update(template).digest("hex")).toBe(approved);
  });

  it("publishes that text line by line as a page and as Markdown", async () => {
    const wanted = source.split("\n").filter(Boolean);
    expect(lines((await open()).article)).toEqual(wanted);

    const markdown = (await fetchText(`${path}.md`)).split("\n");
    const approvedLines = source.trimEnd().split("\n");
    expect(markdown.slice(0, approvedLines.length)).toEqual(approvedLines);
    const extra = markdown.slice(approvedLines.length).filter(Boolean);
    expect(extra.filter((line) => !/^(<!-- two-|> |\[Back to the homepage\])/.test(line))).toEqual(
      [],
    );
  });

  it("shows the title, the date and the contents list, then the text", async () => {
    const { article } = await open();
    const order = article.childNodes.filter(isElement).map(({ tagName }) => tagName);
    expect(order.slice(0, 5)).toEqual(["h1", "p", "nav", "hr", "h2"]);
  });

  it("lists every section once, in order, and each link reaches its heading", async () => {
    const { page, headings, contents } = await open();
    const ids = page.flatMap((element) => attr(element, "id") ?? []);
    expect(new Set(ids).size, "ids are unique on the whole page").toBe(ids.length);
    expect(headings.every((heading) => attr(heading, "id"))).toBe(true);

    const links = elements(contents).filter(({ tagName }) => tagName === "a");
    const targets = headings.filter(({ tagName }) => tagName !== "h1");
    expect(links.map((link) => attr(link, "href"))).toEqual(
      targets.map((heading) => `#${attr(heading, "id")}`),
    );
    expect(links.map(text)).toEqual(targets.map((heading) => text(heading).replace(/^\d+\. /, "")));
    expect(targets.filter(({ tagName }) => tagName === "h2").map(text)).toEqual(
      Array.from({ length: sections }, (_, i) => expect.stringMatching(`^${i + 1}\\. `)),
    );
    for (const link of page.filter(({ tagName }) => tagName === "a")) {
      const href = attr(link, "href")!;
      if (href.startsWith("#")) expect(ids, href).toContain(href.slice(1));
    }
  });

  it("links the legal address to email in its approved places and nowhere else", async () => {
    const { page, article } = await open();
    let section = "";
    const found: { section: string; inside: string; text: string; href?: string }[] = [];
    for (const block of article.childNodes.filter(isElement)) {
      if (block.tagName === "h2") section = text(block);
      for (const parent of [block, ...elements(block)])
        for (const link of parent.childNodes.filter(isElement))
          if (attr(link, "href")?.startsWith("mailto:"))
            found.push({
              section,
              inside: parent.tagName,
              text: text(link),
              href: attr(link, "href"),
            });
    }
    expect(found).toEqual(
      legalLinks.map((place) => ({ ...place, text: LEGAL_EMAIL, href: LEGAL_LINK })),
    );
    expect(text(article).split(LEGAL_EMAIL)).toHaveLength(legalLinks.length + 1);
    expect(page.filter((element) => attr(element, "href")?.startsWith("mailto:"))).toHaveLength(
      legalLinks.length,
    );
    expect(await fetchText(`${path}.md`)).not.toContain("mailto:");
  });

  it("reports its version only in the invisible marker", async () => {
    const [html, markdown] = [await fetchText(path), await fetchText(`${path}.md`)];
    expect(publishedVersion(path, html)).toBe(version);
    expect(publishedVersion(`${path}.md`, markdown)).toBe(version);
    expect(text((await open()).article)).not.toMatch(/\bversion\b|\{date\}/i);
  });

  it("uses the shared site header and footer", async () => {
    const { page } = await open();
    expect(attr(page.find(({ tagName }) => tagName === "header")!, "class")).toBe("ember-top");
    expect(attr(page.find(({ tagName }) => tagName === "footer")!, "class")).toBe("ember-foot");
    expect(page.map((element) => attr(element, "href"))).toContain("/policy.css");
  });
});

it("nests the four parts of the information we collect under section 2", async () => {
  const html = await fetchText("/privacy");
  const contents = html.slice(html.indexOf("<ol>"), html.indexOf("</ol>"));
  expect(contents.match(/<ul>/g)).toHaveLength(1);
  expect(contents).toContain(
    `<li><a href="#information-we-collect">Information we collect</a>
<ul>
<li><a href="#information-you-give-us">Information you give us</a></li>
<li><a href="#activity-in-our-discord">Activity in our Discord</a></li>
<li><a href="#games-and-other-services">Games and other services</a></li>
<li><a href="#your-browser-and-device">Your browser and device</a></li>
</ul></li>`,
  );
});

describe("renderPolicyPage refuses a text it cannot number or link", () => {
  const page = (body: string) =>
    renderPolicyPage(`# Title\n\nLast updated: May 1, 2030\n\n${body}`, "title");
  it.each([
    ["a missing number", "## Who we are\n", /must be number 1/],
    ["a skipped number", "## 1. One\n\n## 3. Three\n", /must be number 2/],
    ["two equal headings", "## 1. Same\n\n### Same\n", /share the link #same/],
    ["a part without a section", "### Part\n", /no section above/],
  ])("%s", (_name, body, error) => {
    expect(() => page(body)).toThrow(error);
  });
  it("a text without its date", () => {
    expect(() => renderPolicyPage("# Title\n\n## 1. One\n", "title")).toThrow(/title and date/);
  });
});
