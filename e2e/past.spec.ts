import { expect, test } from "./fixtures";

test("past archive renders the seeded row on page one", async ({ page }) => {
  const response = await page.goto("/events/past");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(page.getByTestId("past-events-list")).toBeVisible();
  await expect(page.getByTestId("past-events-list")).toContainText("E2E Past Night");
  await expect(page.getByTestId("past-events-empty")).toHaveCount(0);
  await expect(page.getByTestId("past-events-out-of-range")).toHaveCount(0);
});

test("past archive page two renders the out-of-range refusal", async ({ page }) => {
  const response = await page.goto("/events/past?page=2");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(page.getByTestId("past-events-out-of-range")).toBeVisible();
  await expect(page.getByTestId("past-events-out-of-range")).toContainText(
    "Page 2 is outside the archive. There is 1 page.",
  );
  await expect(page.getByTestId("past-events-list")).toBeHidden();
  await expect(page.getByTestId("past-events-empty")).toHaveCount(0);
});

test("past archive out-of-range page renders without error", async ({ page }) => {
  const response = await page.goto("/events/past?page=9999");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("past-events")).toBeVisible();
  await expect(page.getByTestId("past-events-out-of-range")).toBeVisible();
  await expect(page.getByTestId("past-events-out-of-range")).toContainText(
    "Page 9999 is outside the archive. There is 1 page.",
  );
  await expect(page.getByTestId("past-events-list")).toBeHidden();
});
