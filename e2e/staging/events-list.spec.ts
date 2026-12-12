import { test, expect } from "./fixtures";
import { emptyStorageState } from "./fixtures";
import {
  SEARCH_ATTEMPT_SETTLE_MS,
  SEARCH_RETRY_BACKOFF_MS,
  searchRetryBudgetMs,
  searchStillErroredError,
} from "../search-retry.mjs";

test.use({ storageState: emptyStorageState });

test("staging events list searches, clears and steps the calendar month", async ({ page }) => {
  test.setTimeout(30_000 + searchRetryBudgetMs());
  await page.goto("/events");
  await expect(page.getByTestId("events-content")).toBeVisible();
  await expect(
    page.getByTestId("events-list").or(page.getByTestId("events-empty-never")),
  ).toBeVisible();

  const miss = `staging-miss-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  await page.getByTestId("events-search").fill(miss);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const missBlock = page.getByTestId("events-empty-search");
  const errorBlock = page.getByTestId("events-empty-error");
  const searchStartedAt = Date.now();
  let retries = 0;
  for (;;) {
    await expect(missBlock.or(errorBlock)).toBeVisible({ timeout: SEARCH_ATTEMPT_SETTLE_MS });
    if (await missBlock.isVisible()) break;
    const pauseMs = SEARCH_RETRY_BACKOFF_MS[retries];
    if (pauseMs === undefined) {
      throw searchStillErroredError(retries + 1, Date.now() - searchStartedAt);
    }
    await page.waitForTimeout(pauseMs);
    retries += 1;
    await page.getByTestId("events-retry").click();
  }
  test.info().annotations.push({ type: "search-retries", description: String(retries) });
  await expect(page.getByTestId("events-empty-search")).toContainText(
    "Nothing matches that search.",
  );
  await page.getByTestId("events-search-clear-empty").click();
  await expect(page.getByTestId("events-empty-search")).toHaveCount(0);

  await page.getByTestId("events-view-calendar").click();
  const month = page.getByTestId("calendar-month");
  await expect(month).toBeVisible();
  const before = await month.textContent();
  await page.getByRole("link", { name: "Next month", exact: true }).click();
  await expect(month).not.toHaveText(before ?? "");
  const after = await month.textContent();
  await page.getByRole("link", { name: "Previous month", exact: true }).click();
  await expect(month).not.toHaveText(after ?? "");
  await expect(month).toHaveText(before ?? "");
});
