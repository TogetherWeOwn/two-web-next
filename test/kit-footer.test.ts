import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

let html: string;
let cleanup: () => void;

beforeAll(async () => {
  const renderer = await createKitSsrRenderer("test/fixtures/kit-footer.svelte");
  cleanup = renderer.cleanup;
  html = renderer.renderPage({});
});

afterAll(() => cleanup?.());

describe("Ember footer", () => {
  it("renders the community description and labelled footer navigation", () => {
    expect(html).toMatch(/<footer\b/);
    expect(html).toMatch(/<p\b[^>]*>\s*Together We Own · adult gaming community/);
    expect(html).not.toContain("1998");
    expect(html).toMatch(/<nav\b[^>]*aria-label="Footer"/);
    for (const [path, label] of [
      ["/about", "About"],
      ["/faq", "FAQ"],
      ["/rules", "House rules"],
      ["/privacy", "Privacy"],
      ["/terms", "Terms"],
    ]) {
      expect(html).toContain(`href="${path}"`);
      expect(html).toContain(`>${label}</a>`);
    }
  });

  it("identifies the operator in the footer without publishing an address", () => {
    const footer = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0];
    expect(footer).toContain("© TWO Gaming LLC");
    expect(footer).not.toContain("76541");
  });
});

describe("footer deals link", () => {
  it("stays off without the layout's deals bit", () => {
    expect(html).not.toContain('href="/deals"');
  });

  it("links the deals hub from both site footers when the layout enables it", async () => {
    const renderer = await createKitSsrRenderer("test/fixtures/kit-footer-deals.svelte");
    try {
      const footers = renderer.renderPage({}).match(/<footer\b[\s\S]*?<\/footer>/g) ?? [];
      expect(footers).toHaveLength(2);
      for (const footer of footers) expect(footer).toContain('<a href="/deals">Game deals</a>');
    } finally {
      renderer.cleanup();
    }
  });
});
