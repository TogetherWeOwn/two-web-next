import { test, expect, localOrigin } from "./fixtures";
import type { Page } from "@playwright/test";
import { LEAF_CRITICAL_CSS_SHA256 } from "../src/leaf-critical-css";

const UI_FONT_PATH = "/fonts/ember-home-sans-v1.woff2";

type FontSwapMetrics = {
  linesBefore: number;
  linesAfter: number;
  clsBefore: number;
  clsAfter: number;
};

async function captureFontSwap(page: Page, width: number): Promise<FontSwapMetrics> {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(() => {
    type ShiftEntry = { hadRecentInput: boolean; value: number };
    const browser = globalThis as any;
    let cls = 0;
    const observer = new browser.PerformanceObserver((list: any) => {
      for (const entry of list.getEntries() as ShiftEntry[]) {
        if (!entry.hadRecentInput) cls += entry.value;
      }
    });
    observer.observe({ type: "layout-shift", buffered: true });
    Object.assign(browser, {
      __fontSwapCls: () => {
        for (const entry of observer.takeRecords() as ShiftEntry[]) {
          if (!entry.hadRecentInput) cls += entry.value;
        }
        return cls;
      },
    });
  });

  let releaseFont!: () => void;
  const release = new Promise<void>((resolveFont) => {
    releaseFont = resolveFont;
  });
  let signalFontRequest!: () => void;
  const fontRequested = new Promise<void>((resolveRequest) => {
    signalFontRequest = resolveRequest;
  });
  const fontPath = /\/fonts\/(?:ember-home-sans-v1|mona-sans-latin-wght)\.woff2$/;
  await page.route(fontPath, async (route) => {
    if (new URL(route.request().url()).pathname === UI_FONT_PATH) signalFontRequest();
    await release;
    await route.continue();
  });
  const response = await page.goto(localOrigin, { waitUntil: "domcontentloaded" });
  expect(response?.status()).toBe(200);
  const csp = response?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain(`style-src 'self' 'sha256-${LEAF_CRITICAL_CSS_SHA256}'`);
  expect(csp).not.toContain("unsafe-inline");
  await fontRequested;
  await page.waitForFunction(
    () => (globalThis as any).performance.getEntriesByName("first-contentful-paint").length > 0,
  );
  expect(
    await page.evaluate(() =>
      (globalThis as any).document.fonts.check('700 48px "Ember Home Sans"'),
    ),
  ).toBe(false);

  const linesBefore = await lineCount(page);
  const clsBefore = await readCls(page);
  releaseFont();
  await page.evaluate(async () => {
    await (globalThis as any).document.fonts.ready;
    await new Promise<void>((resolveFrame) =>
      (globalThis as any).requestAnimationFrame(() =>
        (globalThis as any).requestAnimationFrame(() => resolveFrame()),
      ),
    );
  });
  expect(
    await page.evaluate(() =>
      (globalThis as any).document.fonts.check('700 48px "Ember Home Sans"'),
    ),
  ).toBe(true);

  await page.unroute(fontPath);
  return {
    linesBefore,
    linesAfter: await lineCount(page),
    clsBefore,
    clsAfter: await readCls(page),
  };
}

async function lineCount(page: Page) {
  return page.locator("#home-heading").evaluate((heading: any) => {
    const lineHeight = Number.parseFloat(getComputedStyle(heading).lineHeight);
    return Math.round(heading.getBoundingClientRect().height / lineHeight);
  });
}

async function readCls(page: Page) {
  return page.evaluate(() => ((globalThis as any).__fontSwapCls as () => number)());
}

test("homepage mobile Ember Home Sans font swap preserves hero layout after FCP", async ({
  page,
}) => {
  for (const width of [340, 360, 390, 412]) {
    const metrics = await captureFontSwap(page, width);

    expect(metrics.linesBefore, `hero should render at ${width}px`).toBeGreaterThan(0);
    expect(
      metrics.linesAfter,
      `hero line count should remain stable at ${width}px; got ${JSON.stringify(metrics)}`,
    ).toBe(metrics.linesBefore);
    expect(
      metrics.clsAfter - metrics.clsBefore,
      `font swap CLS should stay within budget at ${width}px; got ${JSON.stringify(metrics)}`,
    ).toBeLessThanOrEqual(0.01);
  }
});

test("font-swap acceptance detects a deliberately incorrect fallback metric", async ({ page }) => {
  const theme = await page.request.get("/theme.css");
  expect(theme.status()).toBe(200);
  const css = await theme.text();
  const brokenCss = css.replace(/size-adjust:\s*[\d.]+%/g, "size-adjust: 50%");
  expect(brokenCss).not.toBe(css);
  await page.route("**/theme.css", (route) =>
    route.fulfill({ contentType: "text/css", body: brokenCss }),
  );

  const sensitiveWidthMetrics = [];
  for (const width of [340, 360]) {
    sensitiveWidthMetrics.push(await captureFontSwap(page, width));
  }
  expect(
    sensitiveWidthMetrics.some(
      (metrics) =>
        metrics.linesAfter !== metrics.linesBefore || metrics.clsAfter - metrics.clsBefore > 0.01,
    ),
    `bad fallback should regress at 340px or 360px; got ${JSON.stringify(sensitiveWidthMetrics)}`,
  ).toBe(true);
});
