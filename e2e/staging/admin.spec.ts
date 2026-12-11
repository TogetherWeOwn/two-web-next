import { qaLoginRetryBudgetMs } from "../qa-login-retry.mjs";
import { test, expect } from "./fixtures";
import {
  emptyStorageState,
  eventFixtureWindow,
  moderatorStorageState,
  persistRotatedStorageState,
} from "./fixtures";
import { loginQaModerator } from "./qa-login";

test.use({ storageState: moderatorStorageState });

test.beforeAll(async () => {
  test.setTimeout(30_000 + qaLoginRetryBudgetMs(1));
  await loginQaModerator();
});

test.afterEach(async ({ context }) => {
  await persistRotatedStorageState(context, moderatorStorageState);
});

// Moderator staging journey. This spec NEVER publishes: the fixture is
// cancelled from draft, so no sync-event carrier is enqueued (only
// published/cancelled statuses enqueue, per src/events/sync.ts). The guest
// sees 403 on the draft, 410 after cancellation.
test("staging moderator creates a draft then cancels it without publishing", async ({
  page,
  browser,
}) => {
  let eventKey: string | undefined;
  const guest = await browser.newContext({ storageState: emptyStorageState });
  try {
    await page.goto("/admin/events");
    await page.getByRole("link", { name: "New event", exact: true }).click();
    const stem = `Staging E2E Draft ${Date.now()}`;
    await page.getByLabel("Title", { exact: true }).fill(stem);
    await page.getByLabel("Game", { exact: true }).fill("Tabletop");
    await page
      .getByLabel("Description", { exact: true })
      .fill("Created by the post-deploy staging suite; cancelled, never published.");
    const window = eventFixtureWindow();
    await page.getByLabel("Starts (local wall time, YYYY-MM-DD HH:mm)").fill(window.startsAt);
    await page.getByLabel("Ends (local wall time, YYYY-MM-DD HH:mm)").fill(window.endsAt);
    await page.getByLabel("Timezone", { exact: true }).fill(window.timezone);
    await page.getByLabel("Location", { exact: true }).fill("Staging lounge");
    await page.getByLabel("Capacity (empty = unlimited)").fill("");
    await page.getByRole("button", { name: "Create draft", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/events\/[0-9A-HJKMNP-TV-Z]{26}\?saved=1$/);
    eventKey = new URL(page.url()).pathname.split("/").at(-1);
    expect(eventKey).toBeDefined();
    expect(eventKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    await expect(page.getByRole("heading", { name: "Status: draft", exact: true })).toBeVisible();
    await expect(page.getByLabel("Starts (local wall time, YYYY-MM-DD HH:mm)")).toHaveValue(
      window.startsAt,
    );
    await expect(page.getByLabel("Ends (local wall time, YYYY-MM-DD HH:mm)")).toHaveValue(
      window.endsAt,
    );
    await expect(page.getByLabel("Timezone", { exact: true })).toHaveValue(window.timezone);
    const saved = page.getByTestId("event-saved-review");
    await expect(saved).toContainText("Saved.");
    const review = saved.getByRole("link", {
      name: "Review the saved event before publishing",
      exact: true,
    });
    await expect(review).toBeVisible();
    await expect(review).toHaveAttribute("href", `/e/${eventKey}?review=1`);

    const draft = await guest.request.get(`/e/${eventKey}`, { maxRedirects: 0 });
    expect(draft.status()).toBe(403);

    await page.getByTestId("cancel-event").click();
    await expect(
      page.getByRole("heading", { name: "Status: cancelled", exact: true }),
    ).toBeVisible();
    const cancelled = await guest.request.get(`/e/${eventKey}`, { maxRedirects: 0 });
    expect(cancelled.status()).toBe(410);
  } finally {
    if (eventKey) {
      await page.goto(`/admin/events/${eventKey}`);
      const cancel = page.getByTestId("cancel-event");
      if (await cancel.isVisible()) {
        await cancel.click();
        await expect(
          page.getByRole("heading", { name: "Status: cancelled", exact: true }),
        ).toBeVisible();
      }
    }
    await guest.close();
  }
});

test("staging moderator reaches the admin panel from their profile header", async ({ page }) => {
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: "QA Moderator", exact: true })).toBeVisible();
  await page.getByTestId("profile-admin-link").click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "Moderation", exact: true })).toBeVisible();
});
