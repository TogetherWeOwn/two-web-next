import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

function countIslandReads(page: Page) {
  let reads = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      request.resourceType() === "fetch" &&
      new URL(request.url()).pathname.startsWith("/events")
    )
      reads += 1;
  });
  return () => reads;
}

async function activateSkipLink(page: Page) {
  await page.locator(".skip-link").focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
}

async function backToAnotherAddress(page: Page, withPage: string, without: string) {
  await page.evaluate(
    `history.pushState(null, "", ${JSON.stringify(withPage)});
     history.pushState(null, "", ${JSON.stringify(without)});
     history.back();`,
  );
}

test("calendar: the skip link issues no island read, a real Back still does", async ({ page }) => {
  const reads = countIslandReads(page);
  await page.goto("/events");
  await expect(page.getByTestId("events-search")).toBeVisible();

  await backToAnotherAddress(page, "/events?q=Community", "/events");
  await expect.poll(reads).toBe(1);
  await expect(page).toHaveURL(/\/events\?q=Community$/);
  await expect(page.locator('[data-island="events-calendar"]')).not.toHaveAttribute("aria-busy");

  await activateSkipLink(page);
  await page.waitForTimeout(500);
  expect(reads(), "skip link must not trigger an island read").toBe(1);
});

test("past archive: the skip link issues no island read, a real Back still does", async ({
  page,
}) => {
  const reads = countIslandReads(page);
  await page.goto("/events/past");
  await expect(page.getByTestId("past-events")).toBeVisible();

  await backToAnotherAddress(page, "/events/past?utm_source=e2e", "/events/past");
  await expect.poll(reads).toBe(1);
  await expect(page).toHaveURL(/\/events\/past\?utm_source=e2e$/);
  await expect(page.locator('[data-island="past-events"]')).not.toHaveAttribute("aria-busy");

  await activateSkipLink(page);
  await page.waitForTimeout(500);
  expect(reads(), "skip link must not trigger an island read").toBe(1);
});
