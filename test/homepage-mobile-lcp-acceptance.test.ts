import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { lighthouseFixture } from "../ci/lighthouse-fixture";

import siteApp from "./helpers/site-app";
const worker = lighthouseFixture(siteApp.fetch);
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

const homepage = readFileSync("web/src/routes/+page.svelte", "utf8");
const fontFace = homepage.match(/@font-face\s*\{[^}]+\}/)?.[0];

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

  it("loads each shared stylesheet once and carries no inline font face", async () => {
    const { html } = await homepageHtml();
    for (const path of ["/styles.css", "/theme.css"]) {
      expect(html.split(`rel="stylesheet" href="${path}"`)).toHaveLength(2);
    }
    expect(html).not.toContain("@font-face");
  });

  it("preloads only the variable home face and the italic accent face", async () => {
    const { html } = await homepageHtml();
    const preloads = [...html.matchAll(/<link[^>]*as="font"[^>]*>/g)].map((m) => m[0]);
    expect(preloads).toHaveLength(2);
    expect(preloads).toEqual(
      expect.arrayContaining([
        expect.stringContaining("/fonts/ember-home-sans-v1.woff2"),
        expect.stringContaining("/fonts/instrument-serif-latin-400-italic.woff2"),
      ]),
    );
    expect(fontFace).toContain("/fonts/ember-home-sans-v1.woff2");
    expect(fontFace).toContain("font-weight: 400 900");
    expect(fontFace).toContain("font-display: swap");
    expect(homepage.match(/@font-face/g)).toHaveLength(1);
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

  it("reports homepage HTML raw weight", async () => {
    const { html } = await homepageHtml();
    const raw = Buffer.byteLength(html, "utf8");
    console.warn(
      `homepage HTML raw bytes: ${raw}; budget ${MAX_HOMEPAGE_HTML_RAW_BYTES}; overage ${Math.max(0, raw - MAX_HOMEPAGE_HTML_RAW_BYTES)} B (gzip ${gzipSync(html).length} B)`,
    );
  });

  it("reports inlined critical-CSS raw weight", async () => {
    const { html } = await homepageHtml();
    const css = [...html.matchAll(/<style[^>]*>([^<]*)<\/style>/g)]
      .map((match) => match[1])
      .join("");
    const raw = Buffer.byteLength(css, "utf8");
    console.warn(
      `inlined CSS raw bytes: ${raw}; budget ${MAX_HOMEPAGE_INLINE_CSS_RAW_BYTES}; overage ${Math.max(0, raw - MAX_HOMEPAGE_INLINE_CSS_RAW_BYTES)} B (gzip ${gzipSync(css).length} B)`,
    );
  });
});
