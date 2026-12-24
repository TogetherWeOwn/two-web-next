import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import {
  compilePrivacyHistory,
  historyOrigin,
  historyRoot,
  renderPrivacyHistory,
  type HistoryTwin,
  type PrivacyHistoryFixture,
} from "../test/helpers/privacy-published-history";

const webRequire = createRequire(join(historyRoot, "web/package.json"));
const { compile: compileTailwind } = webRequire("@tailwindcss/node");
let fixture: PrivacyHistoryFixture;
let siteCss: { build: (candidates: string[]) => string };
test.use({ javaScriptEnabled: false, serviceWorkers: "block" });
test.beforeAll(async () => {
  fixture = await compilePrivacyHistory();
  expect(fixture.css).toContain(
    readFileSync(join(historyRoot, "web/src/lib/site-header.css"), "utf8"),
  );
  // The layout loads app.css on every SvelteKit page. The fixture renders the page without it.
  siteCss = await compileTailwind(readFileSync(join(historyRoot, "web/src/app.css"), "utf8"), {
    base: join(historyRoot, "web/src"),
    onDependency: () => {},
  });
});

async function openPrivacy(page: Page, twin: HistoryTwin) {
  const externalRequests: string[] = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== historyOrigin) {
      externalRequests.push(url.origin);
      return route.abort();
    }
    if (url.pathname === "/privacy") {
      const result = await renderPrivacyHistory(fixture, twin);
      expect(result.status).toBe(200);
      expect(result.touches).toEqual([]);
      const classes = [...result.html.matchAll(/class="([^"]+)"/g)].flatMap(([, names]) =>
        names!.split(/\s+/),
      );
      const css = twin === "Kit" ? `${siteCss.build(classes)}\n${fixture.css}` : "";
      expect(css).not.toContain("</style");
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: css ? result.html.replace("</head>", `<style>${css}</style></head>`) : result.html,
      });
    }
    const asset = resolve(historyRoot, "public", `.${url.pathname}`);
    if (!asset.startsWith(join(historyRoot, "public") + "/") || !existsSync(asset))
      return route.abort();
    return route.fulfill({ path: asset });
  });
  await page.goto(`${historyOrigin}/privacy`);
  return externalRequests;
}

async function capture(page: Page, twin: HistoryTwin, width: number, state: string) {
  const directory = process.env.PRIVACY_HISTORY_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({
    path: join(directory, `${twin}-${width}-${state}.png`),
    animations: "disabled",
  });
}

for (const twin of ["Hono", "Kit"] as const) {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    test(`${twin} ${viewport.width} PH-BC01 CONTROL real current policy fixture is accessible and has no script or overflow`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        javaScriptEnabled: true,
        viewport,
        serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await openPrivacy(page, twin);
        await expect(
          page.getByRole("heading", { level: 1, name: "Privacy Policy", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Last updated: December 23, 2026", { exact: true }),
        ).toBeVisible();
        await expect(page.locator('meta[name="two-policy-version"]')).toHaveAttribute(
          "content",
          "18",
        );
        await expect(page.locator("main")).not.toContainText(/\bversions?\b|What changes/i);
        await expect(page.locator('main a[href*="github.com"]')).toHaveCount(0);
        await capture(page, twin, viewport.width, "current");
        await expect(page.locator("script")).toHaveCount(0);
        expect(await page.locator("html").evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
          viewport.width,
        );
        const results = await new AxeBuilder({ page }).analyze();
        expect(
          results.violations.filter(({ impact }) => impact === "critical" || impact === "serious"),
        ).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test(`${twin} ${viewport.width} footer copyright lines up when it wraps and keeps its gap when it does not`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await openPrivacy(page, twin);
      const { name, copyright } = await page.locator(".footer-copy").evaluate(async (copy) => {
        await document.fonts.ready;
        const range = document.createRange();
        const label = copy.firstChild as Text;
        range.setStart(label, label.data.search(/\S/));
        range.setEnd(label, label.data.trimEnd().length);
        const box = ({ left, right, top, bottom }: DOMRect) => ({ left, right, top, bottom });
        return {
          name: box(range.getBoundingClientRect()),
          copyright: box(copy.querySelector("span")!.getBoundingClientRect()),
        };
      });
      if (viewport.width === 390) {
        expect(copyright.top).toBeGreaterThanOrEqual(name.bottom - 1);
        expect(copyright.left).toBeCloseTo(name.left, 1);
      } else {
        expect(copyright.top).toBeLessThan(name.bottom);
        expect(Math.abs(copyright.left - name.right - 11)).toBeLessThan(0.5);
      }
    });
  }
}
