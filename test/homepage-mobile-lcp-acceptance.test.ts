import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import worker from "../ci/lighthouse-worker";

const require = createRequire(import.meta.url);
const lighthouserc = require("../ci/lighthouserc.cjs").ci;

const MAX_HOMEPAGE_HTML_RAW_BYTES = 26732;
const MAX_HOMEPAGE_INLINE_CSS_RAW_BYTES = 20697;

const context = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

async function homepageHtml(): Promise<{ status: number; html: string }> {
  const response = await worker.fetch(
    new Request("http://127.0.0.1:8787/"),
    {
      DATABASE_URL: "postgres://must-not-connect.invalid/forbidden",
      DB: { connectionString: "postgres://must-not-connect.invalid/forbidden" },
      DISCORD_BOT_TOKEN: "must-not-use",
    },
    context,
  );
  return { status: response.status, html: await response.text() };
}

function inlineCss(html: string): string {
  const match = html.match(/<style>([\s\S]*?)<\/style>/);
  expect(match, "homepage carries the inlined critical-CSS bundle").not.toBeNull();
  return match![1]!;
}

describe("homepage mobile LCP acceptance", () => {
  it("pins the 2000 ms mobile LCP budget: the budget stays, the page gets faster", () => {
    expect(lighthouserc.assert.assertions["largest-contentful-paint"]).toEqual([
      "warn",
      { maxNumericValue: 2000, aggregationMethod: "median" },
    ]);
  });

  it("measures the populated fixture homepage, never a fallback", async () => {
    const outbound = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected outbound fetch"));
    try {
      const { status, html } = await homepageHtml();
      expect(status).toBe(200);
      expect(html).toContain('data-testid="home-events-list"');
      expect(html).toContain('data-testid="featured-content"');
      expect(html).toContain("Lighthouse fixture community news");
      expect(html).not.toContain('data-testid="home-events-empty"');
      expect(html).not.toContain('data-state="unavailable"');
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      outbound.mockRestore();
    }
  });

  it("keeps zero render-blocking stylesheets on /", async () => {
    const { html } = await homepageHtml();
    expect(html).not.toContain('rel="stylesheet"');
    expect(inlineCss(html)).toContain(".hero h1");
  });

  it("retains exactly one font preload (Mona Sans variable): never add a second preload as a fix", async () => {
    const { html } = await homepageHtml();
    const preloads = [...html.matchAll(/<link[^>]*as="font"[^>]*>/g)].map((m) => m[0]);
    expect(preloads).toHaveLength(1);
    expect(preloads[0]).toContain("/fonts/mona-sans-latin-wght.woff2");
  });

  it("retains the Mona Sans Fallback swap chain for delayed font swaps", async () => {
    const { html } = await homepageHtml();
    const css = inlineCss(html);
    expect(css).toMatch(/@font-face\s*\{\s*font-family:\s*["']?Mona Sans Fallback["']?\s*;/);
    expect(css).toMatch(/size-adjust:\s*103\.33%/);
    expect(css).toMatch(/ascent-override:\s*105\.49%/);
    expect(css).toMatch(/descent-override:\s*30\.97%/);
    expect(css).toMatch(/font-weight:\s*200 900/);
    expect(css).toMatch(
      /--font-display:\s*Mona Sans,\s*["']Mona Sans Fallback["'],\s*system-ui,\s*sans-serif/,
    );
  });

  it("keeps homepage images non-blocking and sized", async () => {
    const { html } = await homepageHtml();
    for (const match of html.matchAll(/<img\b[^>]*>/g)) {
      const img = match[0];
      if (img.includes('class="featured-image"')) {
        expect(img).toContain('loading="lazy"');
        expect(img).toContain('decoding="async"');
      }
      expect(img).toMatch(/width="[0-9]+"/);
      expect(img).toMatch(/height="[0-9]+"/);
    }
    expect(html).toContain("<img");
  });

  it("serves a single variable display face: no static second-weight fetch on the funnel top", async () => {
    const { html } = await homepageHtml();
    expect(inlineCss(html)).not.toContain("display-latin-500");
    expect(inlineCss(html)).toContain("mona-sans-latin-wght.woff2");
  });

  it("sets no exact 500 weight on the homepage", async () => {
    const { html } = await homepageHtml();
    expect(inlineCss(html)).not.toContain("font-weight: 500;");
  });

  it("reports homepage HTML raw weight", async () => {
    const { html } = await homepageHtml();
    const raw = Buffer.byteLength(html, "utf8");
    console.warn(
      `homepage HTML raw bytes: ${raw}; budget ${MAX_HOMEPAGE_HTML_RAW_BYTES}; overage ${Math.max(0, raw - MAX_HOMEPAGE_HTML_RAW_BYTES)} B (gzip ${gzipSync(html).length} B)`,
    );
  });

  it("reports inlined critical-CSS raw weight", async () => {
    const { html } = await homepageHtml();
    const css = inlineCss(html);
    const raw = Buffer.byteLength(css, "utf8");
    console.warn(
      `inlined CSS raw bytes: ${raw}; budget ${MAX_HOMEPAGE_INLINE_CSS_RAW_BYTES}; overage ${Math.max(0, raw - MAX_HOMEPAGE_INLINE_CSS_RAW_BYTES)} B (gzip ${gzipSync(css).length} B)`,
    );
  });
});
