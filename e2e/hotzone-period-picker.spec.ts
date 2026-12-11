// Hermetic real SSR fixtures. No app server, DB, sessions or remote analytics.
// Run: NODE_OPTIONS=--import=tsx TZ=America/Los_Angeles npx playwright test --config=e2e hotzone-period-picker.spec.ts --workers=1
// Normal CI also discovers this file with its existing e2e/*.spec.ts glob.
// PERIOD_SCREENSHOT_DIR captures selected/reset/error states for visual review.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { textContrast } from "../ci/a11y-interactions.mjs";
import { committedPeriods, periodNow, periodPaths } from "../test/fixtures/hotzone-period-picker";
import {
  compilePeriodKit,
  periodOrigin,
  renderKitHotzoneStyleFixture,
  renderPeriodRequest,
  type PeriodKit,
  type PeriodTwin,
} from "../test/helpers/hotzone-period-picker";

const root = fileURLToPath(new URL("../", import.meta.url));
const webRequire = createRequire(join(root, "web/package.json"));
const { compile: compileTailwind } = webRequire("@tailwindcss/node");
let kit: PeriodKit;
let sharedCss: string;
let kitCss: { build: (candidates: string[]) => string };

test.use({ javaScriptEnabled: false, serviceWorkers: "block", timezoneId: "America/Los_Angeles" });
test.beforeAll(async () => {
  kit = await compilePeriodKit();
  expect(kit.css).toContain(readFileSync(join(root, "web/src/lib/site-header.css"), "utf8"));
  sharedCss = ["styles.css", "theme.css", "schedule-theme.css"]
    .map((path) => readFileSync(join(root, "public", path), "utf8"))
    .join("\n");
  kitCss = await compileTailwind(readFileSync(join(root, "web/src/app.css"), "utf8"), {
    base: join(root, "web/src"),
    onDependency: () => {},
  });
});
test.afterAll(() => kit?.dispose());

async function fixture(page: Page, twin: PeriodTwin, populated?: boolean) {
  const requests: { method: string; path: string; status: number }[] = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== periodOrigin) return route.abort();
    if (request.isNavigationRequest() && url.pathname.startsWith("/hotzones")) {
      const path = `${url.pathname}${url.search}`;
      const result =
        populated === undefined
          ? await renderPeriodRequest(twin, path, kit, periodNow)
          : renderKitHotzoneStyleFixture(kit, path, populated);
      requests.push({
        method: request.method(),
        path,
        status: result.status,
      });
      const candidates = [...result.html.matchAll(/class="([^"]+)"/g)].flatMap((match) =>
        match[1]!.split(/\s+/),
      );
      const css =
        twin === "Kit" ? `${sharedCss}\n${kitCss.build(candidates)}\n${kit.css}` : sharedCss;
      expect(css).not.toContain("</style");
      return route.fulfill({
        status: result.status,
        contentType: "text/html",
        body: result.html.replace("</head>", `<style>${css}</style></head>`),
      });
    }
    const asset = resolve(root, "public", `.${url.pathname}`);
    if (!asset.startsWith(join(root, "public") + "/") || !existsSync(asset)) return route.abort();
    return route.fulfill({ path: asset });
  });
  return requests;
}

async function capture(page: Page, twin: string, path: string, width: number, state: string) {
  if (!process.env.PERIOD_SCREENSHOT_DIR) return;
  mkdirSync(process.env.PERIOD_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: join(
      process.env.PERIOD_SCREENSHOT_DIR,
      `${twin}-${path.replace(/\//g, "-")}-${width}-${state}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
}

async function tabTo(page: Page, target: Locator) {
  for (let n = 0; n < 40; n += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((node) => node === node.ownerDocument.activeElement)) break;
  }
  await expect(target).toBeFocused();
}

for (const twin of ["Hono", "Kit"] as const) {
  for (const path of periodPaths) {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      test(`${twin} ${path} ${viewport.width}: native keyboard apply, UTC shortcuts and route-local reset`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const requests = await fixture(page, twin);
        await page.goto(`${periodOrigin}${path}?season=2026-02`);
        await capture(page, twin, path, viewport.width, "selected");
        const input = page.locator('input[name="season"]');
        await expect(input).toHaveCount(1, { timeout: 1000 });
        await expect(page.getByLabel(/period|season/i).and(input)).toBeVisible();
        await expect(input).toHaveValue("2026-02");
        await tabTo(page, input);
        for (const value of ["2026", "2026-04", "2026-Q2", "all"]) {
          if (!(await input.evaluate((node) => node === node.ownerDocument.activeElement))) {
            await tabTo(page, input);
          }
          await page.keyboard.press("ControlOrMeta+A");
          await page.keyboard.insertText(value);
          await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
          const applied = new URL(page.url());
          expect(applied.pathname).toBe(path);
          // Explicit all is still accepted by the existing grammar. Its
          // canonical URL and reset/All anchor omit redundant query state.
          expect(applied.searchParams.get("season") ?? "all").toBe(value);
          expect([...applied.searchParams.keys()].every((key) => key === "season")).toBe(true);
          await expect(input).toHaveValue(value);
          expect(requests.at(-1)?.method).toBe("GET");
          expect(requests.at(-1)?.status).toBe(200);
        }
        for (const [label, value] of [
          ["This month", "2026-04"],
          ["This quarter", "2026-Q2"],
        ]) {
          const anchor = page.getByRole("link", { name: label, exact: true });
          await expect(anchor).toHaveAttribute("href", `${path}?season=${value}`);
          await Promise.all([page.waitForNavigation(), anchor.press("Enter")]);
          expect(new URL(page.url()).pathname).toBe(path);
          await expect(input).toHaveValue(value!);
        }
        const all = page.getByRole("link", { name: "All available data", exact: true });
        await expect(all).toHaveAttribute("href", path);
        await Promise.all([page.waitForNavigation(), all.press("Enter")]);
        expect(page.url()).toBe(`${periodOrigin}${path}`);
        await expect(input).toHaveValue("all");
        await capture(page, twin, path, viewport.width, "reset");
        const width = await page.locator("html").evaluate((node) => node.scrollWidth);
        expect(width).toBeLessThanOrEqual(viewport.width);
        const form = input.locator("xpath=ancestor::form");
        const controls = form.locator("input,button,select,a");
        for (const control of await controls.all()) {
          if (!(await control.isVisible())) continue;
          const box = await control.boundingBox();
          expect(box).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
        }
        await tabTo(page, input);
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText("not-a-season");
        const [refusal] = await Promise.all([
          page.waitForNavigation(),
          page.keyboard.press("Enter"),
        ]);
        expect(refusal?.status()).toBe(400);
        expect(requests.at(-1)).toEqual({
          method: "GET",
          path: `${path}?season=not-a-season`,
          status: 400,
        });
        await capture(page, twin, path, viewport.width, "submitted-error");
      });

      test(`${twin} ${path} ${viewport.width}: invalid bookmark remains a refusal, not all data`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const requests = await fixture(page, twin);
        const reset = await page.goto(`${periodOrigin}${path}`);
        expect(reset?.status()).toBe(200);
        await capture(page, twin, path, viewport.width, "bare-all");
        const response = await page.goto(`${periodOrigin}${path}?season=not-a-season`);
        expect(response?.status()).toBe(400);
        expect(requests).toEqual([
          { method: "GET", path, status: 200 },
          { method: "GET", path: `${path}?season=not-a-season`, status: 400 },
        ]);
        await expect(page.locator('input[name="season"][value="all"]')).toHaveCount(0);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await capture(page, twin, path, viewport.width, "error");
      });
    }
  }
}

function hotzoneNavigation(page: Page) {
  return page.getByRole("navigation", { name: "Hot zones", exact: true });
}

test("Kit Hotzones navigation identifies only the exact current page", async ({ page }) => {
  await fixture(page, "Kit");
  for (const [index, path] of periodPaths.entries()) {
    for (const { query, value } of committedPeriods) {
      await test.step(path + query, async () => {
        const response = await page.goto(`${periodOrigin}${path}${query}`);
        expect(response?.status()).toBe(200);
        const suffix = value === "all" ? "" : query;
        const labels =
          index === 0
            ? ["All hot zones", "Joins heatmap", "Voice heatmap", "Games heatmap"]
            : ["All hot zones", "joins", "voice", "games"];
        const navigation = hotzoneNavigation(page);
        await expect(navigation).toHaveCount(1);
        await expect(navigation.getByRole("link")).toHaveText(labels);
        const links = await navigation.getByRole("link").evaluateAll((anchors) =>
          anchors.map((anchor) => ({
            href: anchor.getAttribute("href"),
            current: anchor.getAttribute("aria-current"),
          })),
        );
        expect(links).toEqual(
          periodPaths.map((linkPath) => ({
            href: linkPath + suffix,
            current: linkPath === path ? "page" : null,
          })),
        );
      });
    }
  }
});

async function interactionColors(target: Locator) {
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    const clear = "rgba(0, 0, 0, 0)";
    let parent = element.parentElement;
    while (parent && getComputedStyle(parent).backgroundColor === clear) {
      parent = parent.parentElement;
    }
    if (!parent) throw new Error("Hotzones control must have a measurable background");
    const adjacent = getComputedStyle(parent).backgroundColor;
    return {
      ink: style.color,
      fill: style.backgroundColor === clear ? adjacent : style.backgroundColor,
      adjacent,
      ring: style.outlineColor,
    };
  });
}

async function captureNavigationFocus(link: Locator, page: Page, state: string, width: number) {
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
  expect(
    await link.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        element.matches(":focus-visible") &&
        ((parseFloat(style.outlineWidth) > 0 && !["none", "hidden"].includes(style.outlineStyle)) ||
          style.boxShadow !== "none")
      );
    }),
  ).toBe(true);
  const name = `kit-review-hotzones-${state}-${width}`;
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, animations: "disabled" });
  await test.info().attach(name, { path, contentType: "image/png" });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  for (const populated of [false, true]) {
    test(`Kit Hotzones Ember interactions at ${viewport.width}px with ${populated ? "populated" : "empty"} grids`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fixture(page, "Kit", populated);
      for (const path of periodPaths) {
        await test.step(path, async () => {
          const query = "?season=2026-02";
          await page.goto(`${periodOrigin}${path}${query}`);
          const nav = hotzoneNavigation(page);
          const current = nav.locator('a[aria-current="page"]');
          await expect(current).toHaveAttribute("href", path + query);
          await expect(current).toHaveCSS("background-color", "rgb(255, 156, 54)");
          await expect(current).toHaveCSS("text-decoration-thickness", "2px");
          const selected = await interactionColors(current);
          expect(textContrast(selected.fill, selected.adjacent)).toBeGreaterThanOrEqual(3);

          const picker = page.getByRole("region", { name: "Choose a period" });
          const input = picker.getByLabel("Period", { exact: true });
          const formControls = [input, picker.getByRole("button", { name: "Apply" })];
          const grids = page.locator("[data-hotzone-scroll]");
          const fixtureCell = grids.first().locator("tbody tr").nth(1).locator("td").nth(9);
          await expect(fixtureCell).toHaveText(populated ? "12" : "0");
          for (const target of [
            ...formControls,
            ...(await picker.getByRole("link").all()),
            ...(await nav.getByRole("link").all()),
            ...(await grids.all()),
          ]) {
            await tabTo(page, target);
            await expect(target).toBeInViewport();
            await expect(target).toHaveCSS("outline-style", "solid");
            await expect(target).toHaveCSS("outline-width", "2px");
            const { ring, ink, fill, adjacent } = await interactionColors(target);
            expect(ring).toBe("rgb(255, 156, 54)");
            if (formControls.includes(target)) {
              await expect(target).toHaveCSS("outline-offset", "1px");
              expect(fill).toBe("rgb(36, 28, 25)");
            }
            expect(textContrast(ring, adjacent)).toBeGreaterThanOrEqual(3);
            expect(textContrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
            if (target === input) {
              await page.keyboard.press("ControlOrMeta+A");
              const { ink, fill } = await input.evaluate((node) => {
                const selection = getComputedStyle(node, "::selection");
                return { ink: selection.color, fill: selection.backgroundColor };
              });
              expect(fill).toBe(selected.fill);
              expect(textContrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
            }
          }
          if (viewport.width === 390) {
            await page.keyboard.press("ArrowRight");
            await expect
              .poll(() => grids.last().evaluate((node) => node.scrollLeft))
              .toBeGreaterThan(0);
          }
          expect(await page.locator("html").evaluate((node) => node.scrollWidth)).toBe(
            viewport.width,
          );
        });
      }
    });
  }

  test(`Kit Hotzones navigation stays keyboard-operable at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await fixture(page, "Kit");
    const query = "?season=2026-02";
    await page.goto(`${periodOrigin}/hotzones${query}`);
    const navigation = hotzoneNavigation(page);
    const joinsHeatmap = navigation.getByRole("link", { name: "Joins heatmap", exact: true });
    await tabTo(page, joinsHeatmap);
    await captureNavigationFocus(joinsHeatmap, page, "index-focus", viewport.width);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${periodOrigin}/hotzones/joins${query}`);

    const all = navigation.getByRole("link", { name: "All hot zones", exact: true });
    await tabTo(page, all);
    await page.keyboard.press("Tab");
    await expect(navigation.getByRole("link", { name: "joins", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    const voice = navigation.getByRole("link", { name: "voice", exact: true });
    await captureNavigationFocus(voice, page, "signal-focus", viewport.width);
    await page.keyboard.press("Tab");
    await expect(navigation.getByRole("link", { name: "games", exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(voice).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${periodOrigin}/hotzones/voice${query}`);

    await tabTo(page, all);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${periodOrigin}/hotzones${query}`);
  });
}

test("Kit Hotzones keeps its current link and keyboard outline visible in forced colors", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ forcedColors: "active" });
  await fixture(page, "Kit");
  await page.goto(`${periodOrigin}/hotzones/joins`);
  const nav = hotzoneNavigation(page);
  const current = nav.getByRole("link", { name: "joins", exact: true });
  await expect(current).toHaveCSS("text-decoration-line", "underline");
  await expect(current).toHaveCSS("text-decoration-thickness", "2px");
  await expect(nav.getByRole("link", { name: "voice", exact: true })).toHaveCSS(
    "text-decoration-thickness",
    "auto",
  );
  await tabTo(page, current);
  await expect(current).toHaveCSS("outline-style", "solid");
  await expect(current).toHaveCSS("outline-width", "2px");
  const systemHighlight = await page.locator("html").evaluate((root) => {
    const probe = root.ownerDocument.createElement("span");
    probe.style.outlineColor = "Highlight";
    root.appendChild(probe);
    const color = getComputedStyle(probe).outlineColor;
    probe.remove();
    return color;
  });
  await expect(current).toHaveCSS("outline-color", systemHighlight);
});
