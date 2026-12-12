import { featuredGuestPoll, featuredJourneyTimeoutMs } from "../featured-guest-poll.mjs";
import { qaLoginRetryBudgetMs } from "../qa-login-retry.mjs";
import { cleanupFeaturedFixture, homeHasHeadline } from "./featured-checks";
import { emptyStorageState, expect, moderatorStorageState, stagingOrigin, test } from "./fixtures";
import { loginQaModerator } from "./qa-login";

test.use({ storageState: moderatorStorageState });

test.beforeAll(async () => {
  test.setTimeout(30_000 + qaLoginRetryBudgetMs(1));
  await loginQaModerator();
});

const LAST_POSITION = "2147483000";

function utcWall(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 16).replace("T", " ");
}

const HOME_POLL = featuredGuestPoll();

// Moderator owns the journey: a published slot is created, shown to a guest on
// the homepage, renamed, then deleted through the UI. The fixture is deleted
// in `finally` by id; an unsuccessful cleanup annotates the original red run.
// Featured content touches no queue and no Discord write-back.
test("staging moderator creates, edits and deletes a featured slot shown on the homepage", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(featuredJourneyTimeoutMs());
  const stamp = Date.now();
  const title = `Staging E2E Featured ${stamp}`;
  const renamed = `Staging E2E Featured Renamed ${stamp}`;
  const body = "Created by the post-deploy staging suite; deleted before the run ends.";
  let id: string | undefined;
  let deleted = false;
  const guestContext = await browser.newContext({ storageState: emptyStorageState });
  try {
    const guest = await guestContext.newPage();

    await page.goto("/admin/featured");
    await page.getByTestId("new-featured").click();
    await page.getByLabel("Headline", { exact: true }).fill(title);
    await page.getByLabel("Body", { exact: true }).fill(body);
    await page.getByLabel("Published", { exact: true }).check();
    await page.getByLabel("Position (lower appears first)", { exact: true }).fill(LAST_POSITION);
    await page
      .getByLabel("Show from (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)", { exact: true })
      .fill(utcWall(-3_600_000));
    await page
      .getByLabel("Show until (UTC, YYYY-MM-DD HH:mm[:ss[.ffffff]], or empty)", { exact: true })
      .fill(utcWall(86_400_000));
    await page.getByTestId("save-featured").click();
    await expect(page).toHaveURL(/\/admin\/featured\/[1-9]\d*$/);
    id = new URL(page.url()).pathname.split("/").at(-1);
    expect(id).toBeDefined();
    await expect(page.getByRole("heading", { name: `Edit ${title}`, exact: true })).toBeVisible();
    await expect(page.getByTestId("featured-preview").getByTestId("featured-item")).toContainText(
      title,
    );

    await expect.poll(() => homeHasHeadline(guest, title, true), HOME_POLL).toBe(true);
    await expect(guest.getByRole("heading", { name: "From the community team" })).toBeVisible();
    const shown = guest
      .getByTestId("featured-content")
      .getByTestId("featured-item")
      .filter({ has: guest.getByRole("heading", { level: 3, name: title, exact: true }) });
    await expect(shown).toHaveCount(1);
    await expect(shown).toContainText(body);

    await page.getByLabel("Headline", { exact: true }).fill(renamed);
    await page.getByTestId("save-featured").click();
    await expect(page.getByRole("heading", { name: `Edit ${renamed}`, exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/admin/featured/${id}$`));
    await expect.poll(() => homeHasHeadline(guest, renamed, true), HOME_POLL).toBe(true);
    await expect(guest.getByRole("heading", { level: 3, name: title, exact: true })).toHaveCount(0);

    await page.getByTestId("delete-featured").click();
    await expect(page).toHaveURL(/\/admin\/featured$/);
    deleted = true;
    await expect(page.getByRole("link", { name: renamed, exact: true })).toHaveCount(0);
    await expect.poll(() => homeHasHeadline(guest, renamed, false), HOME_POLL).toBe(true);
    const gone = await page.goto(`/admin/featured/${id}`);
    expect(gone?.status()).toBe(404);
  } finally {
    try {
      if (id !== undefined && !deleted) {
        await cleanupFeaturedFixture(page.request, id, stagingOrigin, testInfo);
      }
    } finally {
      await guestContext.close();
    }
  }
});
