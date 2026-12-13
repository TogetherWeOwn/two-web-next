import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const reviewViewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
  { width: 320, height: 844 },
];

async function attachReviewScreenshot(page: Page, name: string) {
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await test.info().attach(name, { path, contentType: "image/png" });
}

test("capture Worker recovery states for review", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-e2e-discord-read": "failed" });
  const states = [
    [
      "partial",
      "/events?view=calendar&month=2099-05&e2e-recovery=partial",
      "events-partial-source",
    ],
    ["error", "/events?q=e2e-no-matching-event-7319", "events-empty-error"],
  ] as const;
  for (const [state, url, testId] of states) {
    for (const viewport of reviewViewports) {
      await page.setViewportSize(viewport);
      await page.goto(url);
      await expect(page.getByTestId(testId)).toBeVisible();
      await attachReviewScreenshot(page, `hono-review-worker-${state}-${viewport.width}`);
    }
  }
});

test("calendar month view shows the chosen month and hides the other month", async ({ page }) => {
  await page.goto("/events?view=calendar&month=2099-05");
  await expect(page.getByTestId("calendar-month")).toHaveText("May 2099");
  await expect(page.getByTestId("events-calendar")).toHaveAttribute("data-month", "2099-05");
  const grid = page.getByTestId("events-calendar-grid");
  await expect(grid).toBeVisible();
  await expect(grid).toContainText("E2E Calendar May");
  await expect(grid).not.toContainText("E2E Calendar June");

  const scroll = page.getByTestId("events-calendar-scroll");
  const originalViewport = page.viewportSize();
  for (const viewport of reviewViewports) {
    await page.setViewportSize(viewport);
    for (const position of ["start", "end"] as const) {
      await scroll.evaluate((element, end) => {
        element.scrollLeft = end ? element.scrollWidth : 0;
      }, position === "end");
      await attachReviewScreenshot(page, `hono-review-calendar-${viewport.width}-${position}`);
    }
  }
  if (originalViewport) await page.setViewportSize(originalViewport);

  await page.goto("/events?view=calendar&month=2099-06");
  await expect(page.getByTestId("calendar-month")).toHaveText("June 2099");
  await expect(page.getByTestId("events-calendar")).toHaveAttribute("data-month", "2099-06");
  const juneGrid = page.getByTestId("events-calendar-grid");
  await expect(juneGrid).toBeVisible();
  await expect(juneGrid).toContainText("E2E Calendar June");
  await expect(juneGrid).not.toContainText("E2E Calendar May");
});
