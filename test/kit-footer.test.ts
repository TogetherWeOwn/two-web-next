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

describe("footer deals link through the root layout", () => {
  let renderDeals: (data: unknown) => string;
  let cleanupDeals: () => void;
  beforeAll(async () => {
    const renderer = await createKitSsrRenderer("test/fixtures/kit-footer-deals.svelte");
    cleanupDeals = renderer.cleanup;
    renderDeals = renderer.renderPage as (data: unknown) => string;
  });
  afterAll(() => cleanupDeals?.());
  const footers = (data: unknown) => renderDeals(data).match(/<footer\b[\s\S]*?<\/footer>/g) ?? [];

  it("links the deals hub from both site footers when layout data enables it", () => {
    const enabled = footers({ requestId: undefined, restoredWrite: false, dealsLinked: true });
    expect(enabled).toHaveLength(2);
    for (const footer of enabled)
      expect(footer).toMatch(/<a\b[^>]*\bhref="\/deals"[^>]*>Game deals<\/a>/);
  });

  it("omits the link when layout data lacks the bit or is absent", () => {
    for (const data of [{ requestId: undefined, restoredWrite: false }, undefined]) {
      const rendered = footers(data);
      expect(rendered).toHaveLength(2);
      for (const footer of rendered) expect(footer).not.toContain('href="/deals"');
    }
  });
});
