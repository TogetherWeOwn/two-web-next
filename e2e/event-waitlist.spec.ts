import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { expect, localOrigin, qaLogin, test } from "./fixtures";

async function cancelFixtureViaApi(request: APIRequestContext, eventKey: string): Promise<number> {
  const response = await request.post(`/admin/events/${eventKey}/cancel`, {
    headers: { Origin: localOrigin },
    maxRedirects: 0,
  });
  const status = response.status();
  console.info("event-fixture-cleanup", JSON.stringify({ eventKey, status }));
  return status;
}

async function cleanUpFixture(
  member: BrowserContext,
  moderator: BrowserContext,
  eventKey: string | undefined,
  withdraw: boolean,
): Promise<void> {
  const note = (description: string) =>
    test.info().annotations.push({ type: "fixture-cleanup", description });
  if (eventKey) {
    if (withdraw) {
      for (const context of [member, moderator]) {
        await context.request
          .delete(`/events/${eventKey}/rsvp`, { headers: { Origin: localOrigin } })
          .catch(() => note("rsvp withdraw failed; the cancel below still frees the seat"));
      }
    }
    try {
      const status = await cancelFixtureViaApi(moderator.request, eventKey);
      if (status !== 303)
        note(`cancel answered ${status}; the local teardown sweep is the backstop`);
    } catch {
      note("cancel request failed; the local teardown sweep is the backstop");
    }
  }
}

async function createDraft(admin: Page, stem: string, capacity: number): Promise<string> {
  await admin.goto("/admin/events");
  await admin.getByRole("link", { name: "New event", exact: true }).click();
  await admin.getByLabel("Title", { exact: true }).fill(stem);
  await admin.getByLabel("Game", { exact: true }).fill("Minecraft");
  await admin
    .getByLabel("Description", { exact: true })
    .fill("Created by the local CI browser suite; cancelled before the run ends.");
  await admin.getByLabel("Starts (local wall time, YYYY-MM-DD HH:mm)").fill("2099-03-01 18:00");
  await admin.getByLabel("Ends (local wall time, YYYY-MM-DD HH:mm)").fill("2099-03-01 20:00");
  await admin.getByLabel("Timezone", { exact: true }).fill("UTC");
  await admin.getByLabel("Location", { exact: true }).fill("Community voice");
  await admin.getByLabel("Capacity (empty = unlimited)").fill(String(capacity));
  await admin.getByRole("button", { name: "Create draft", exact: true }).click();
  await expect(admin).toHaveURL(/\/admin\/events\/[0-9A-HJKMNP-TV-Z]{26}(?:\?saved=1)?$/);
  const eventKey = new URL(admin.url()).pathname.split("/").at(-1);
  expect(eventKey).toBeDefined();
  expect(eventKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(admin.getByRole("heading", { name: "Status: draft", exact: true })).toBeVisible();
  return eventKey as string;
}

async function publishDraft(admin: Page): Promise<void> {
  await admin.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(
    admin.getByRole("heading", { name: "Status: published", exact: true }),
  ).toBeVisible();
}

test("member waitlist join/leave and promotion share one login pair", async ({
  page,
  context,
  browser,
}) => {
  test.slow();
  await qaLogin(context, "qa-member");
  const moderator = await browser.newContext({
    baseURL: localOrigin,
    ignoreHTTPSErrors: true,
  });
  await qaLogin(moderator, "qa-moderator");
  let joinLeaveKey: string | undefined;
  let promotionKey: string | undefined;
  try {
    const admin = await moderator.newPage();
    const base = Date.now();

    joinLeaveKey = await createDraft(admin, `E2E Waitlist ${base}`, 1);
    await publishDraft(admin);

    const seat = await moderator.request.put(`/events/${joinLeaveKey}/rsvp`, {
      data: { status: "going" },
      headers: { Origin: localOrigin },
    });
    expect(seat.status()).toBe(201);
    expect(((await seat.json()) as { data: { status: string } }).data.status).toBe("going");

    await page.goto(`/e/${joinLeaveKey}`);
    await expect(
      page.getByRole("heading", { name: `E2E Waitlist ${base}`, exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("event-going-count")).toContainText("1 of 1 going");
    await expect(page.getByTestId("event-full")).toContainText("This one's full.");
    await expect(page.getByTestId("waitlist-join")).toBeVisible();
    const joined = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${joinLeaveKey}/rsvp`) &&
        response.request().method() === "PUT",
    );
    await page.getByTestId("waitlist-join").click();
    const joinResponse = await joined;
    expect(joinResponse.status()).toBe(201);
    const joinBody = (await joinResponse.json()) as {
      data: { status: string; waitlist_position: number | null };
    };
    expect(joinBody.data.status).toBe("waitlisted");
    expect(joinBody.data.waitlist_position).toBe(1);
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await expect(page.getByTestId("waitlist-leave")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await expect(page.getByTestId("waitlist-leave")).toBeVisible();
    await expect(page.getByTestId("waitlist-claim")).toHaveCount(0);

    const left = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${joinLeaveKey}/rsvp`) &&
        response.request().method() === "DELETE",
    );
    await page.getByTestId("waitlist-leave").click();
    expect((await left).status()).toBe(204);
    await expect(page.getByTestId("waitlist-join")).toBeVisible();
    await expect(page.getByTestId("event-full")).toBeVisible();
    await expect(page.getByTestId("waitlist-position")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("waitlist-join")).toBeVisible();
    await expect(page.getByTestId("waitlist-position")).toHaveCount(0);

    promotionKey = await createDraft(admin, `E2E Promotion ${base}`, 1);
    await publishDraft(admin);

    const promotedSeat = await moderator.request.put(`/events/${promotionKey}/rsvp`, {
      data: { status: "going" },
      headers: { Origin: localOrigin },
    });
    expect(promotedSeat.status()).toBe(201);
    expect(((await promotedSeat.json()) as { data: { status: string } }).data.status).toBe("going");

    await page.goto(`/e/${promotionKey}`);
    await expect(
      page.getByRole("heading", { name: `E2E Promotion ${base}`, exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("event-going-count")).toContainText("1 of 1 going");
    await expect(page.getByTestId("event-full")).toContainText("This one's full.");
    const promotedJoin = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${promotionKey}/rsvp`) &&
        response.request().method() === "PUT",
    );
    await page.getByTestId("waitlist-join").click();
    expect((await promotedJoin).status()).toBe(201);
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await page.reload();
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await expect(page.getByTestId("waitlist-claim")).toHaveCount(0);

    const withdrawn = await moderator.request.delete(`/events/${promotionKey}/rsvp`, {
      headers: { Origin: localOrigin },
    });
    expect(withdrawn.status()).toBe(204);

    await page.reload();
    await expect(page.getByTestId("rsvp-confirmed")).toContainText("You're in");
    await expect(page.getByTestId("rsvp-withdraw")).toBeVisible();
    await expect(page.getByTestId("event-going-count")).toContainText("1 of 1 going");
    await expect(page.getByTestId("waitlist-position")).toHaveCount(0);
    await expect(page.getByTestId("waitlist-claim")).toHaveCount(0);
    await expect(page.getByTestId("waitlist-join")).toHaveCount(0);
    await expect(page.getByTestId("waitlist-leave")).toHaveCount(0);
    await expect(page.getByTestId("event-full")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("rsvp-confirmed")).toContainText("You're in");
    await expect(page.getByTestId("waitlist-position")).toHaveCount(0);
  } finally {
    try {
      await cleanUpFixture(context, moderator, joinLeaveKey, true);
      await cleanUpFixture(context, moderator, promotionKey, true);
    } finally {
      await moderator.close().catch(() => {});
    }
  }
});
