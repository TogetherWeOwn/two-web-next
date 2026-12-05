import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

describe("primary nav deals link through the root layout", () => {
  let renderHeaders: (data: unknown) => string;
  let cleanup: () => void;
  beforeAll(async () => {
    const renderer = await createKitSsrRenderer("test/fixtures/kit-header-deals.svelte");
    cleanup = renderer.cleanup;
    renderHeaders = renderer.renderPage as (data: unknown) => string;
  });
  afterAll(() => cleanup?.());
  const navs = (data: unknown) =>
    renderHeaders(data).match(/<nav\b[^>]*aria-label="Primary"[\s\S]*?<\/nav>/g) ?? [];

  it("links Deals after Events in both header variants when layout data enables it", () => {
    const enabled = navs({ requestId: undefined, restoredWrite: false, dealsLinked: true });
    expect(enabled).toHaveLength(2);
    for (const nav of enabled) {
      expect(nav).toMatch(/<a\b[^>]*\bhref="\/deals"[^>]*>Deals<\/a>/);
      expect(nav.indexOf('href="/events"')).toBeLessThan(nav.indexOf('href="/deals"'));
    }
  });

  it("omits the link when layout data lacks the bit or is absent", () => {
    for (const data of [{ requestId: undefined, restoredWrite: false }, undefined]) {
      const rendered = navs(data);
      expect(rendered).toHaveLength(2);
      for (const nav of rendered) expect(nav).not.toContain('href="/deals"');
    }
  });
});
