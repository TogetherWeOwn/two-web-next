import { test, expect } from "./fixtures";
import { emptyStorageState } from "./fixtures";

test.use({ storageState: emptyStorageState });

test("staging past archive renders the list or the empty state", async ({ page }) => {
  const response = await page.goto("/events/past");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(page.getByTestId("past-events-list")).toHaveCount(1);
  if ((await page.getByTestId("past-events-empty").count()) > 0) {
    await expect(page.getByTestId("past-events-empty")).toBeVisible();
    await expect(page.getByTestId("past-events-list")).toBeHidden();
    await expect(page.getByTestId("past-events-out-of-range")).toHaveCount(0);
  } else if ((await page.getByTestId("past-events-out-of-range").count()) > 0) {
    await expect(page.getByTestId("past-events-out-of-range")).toBeVisible();
    await expect(page.getByTestId("past-events-list")).toBeHidden();
  } else {
    await expect(page.getByTestId("past-events-list")).toBeVisible();
  }
});

test("staging past archive page two advances or stays valid", async ({ page }) => {
  const response = await page.goto("/events/past?page=2");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(page.getByTestId("past-events-list")).toHaveCount(1);
  if ((await page.getByTestId("past-events-empty").count()) > 0) {
    await expect(page.getByTestId("past-events-empty")).toBeVisible();
    await expect(page.getByTestId("past-events-list")).toBeHidden();
    await expect(page.getByTestId("past-events-out-of-range")).toHaveCount(0);
  } else if ((await page.getByTestId("past-events-out-of-range").count()) > 0) {
    await expect(page.getByTestId("past-events-out-of-range")).toBeVisible();
    await expect(page.getByTestId("past-events-list")).toBeHidden();
  } else {
    await expect(page.getByTestId("past-events-list")).toBeVisible();
  }
});

test("staging past archive out-of-range page renders without error", async ({ page }) => {
  const response = await page.goto("/events/past?page=9999");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(
    page.getByTestId("past-events-out-of-range").or(page.getByTestId("past-events-empty")),
  ).toBeVisible();
});
