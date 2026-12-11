import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { qaLoginRetryBudgetMs } from "../qa-login-retry.mjs";
import { assertFreshPendingRsvp, assertNoRsvpSyncNotes } from "../rsvp-pending";
import {
  emptyStorageState,
  eventFixtureWindow,
  expect,
  memberStorageState,
  moderatorStorageState,
  stagingOrigin,
  test,
} from "./fixtures";
import { loginQaIdentities } from "./qa-login";

test.beforeAll(async () => {
  test.setTimeout(30_000 + qaLoginRetryBudgetMs(2));
  await loginQaIdentities();
});

async function cancelFixtureViaApi(request: APIRequestContext, eventKey: string): Promise<number> {
  const response = await request.post(`/admin/events/${eventKey}/cancel`, {
    headers: { Origin: stagingOrigin },
    maxRedirects: 0,
  });
  const status = response.status();
  console.info("event-fixture-cleanup", JSON.stringify({ eventKey, status }));
  return status;
}

async function cleanUpFixture(
  moderator: BrowserContext,
  member: BrowserContext,
  eventKey: string | undefined,
  withdraw: boolean,
): Promise<void> {
  const note = (description: string) =>
    test.info().annotations.push({ type: "fixture-cleanup", description });
  if (eventKey) {
    if (withdraw) {
      for (const context of [member, moderator]) {
        await context.request
          .delete(`/events/${eventKey}/rsvp`, { headers: { Origin: stagingOrigin } })
          .catch(() => note("rsvp withdraw failed; the cancel below still frees the seat"));
      }
    }
    try {
      const status = await cancelFixtureViaApi(moderator.request, eventKey);
      if (status !== 303) note(`cancel answered ${status}; global teardown sweeps the fixture`);
    } catch {
      note("cancel request failed; global teardown sweeps the fixture");
    }
  }
  await Promise.allSettled([member.close(), moderator.close()]);
}

async function createDraft(
  admin: Page,
  stem: string,
  capacity: number,
  window: ReturnType<typeof eventFixtureWindow>,
): Promise<string> {
  await admin.goto("/admin/events");
  await admin.getByRole("link", { name: "New event", exact: true }).click();
  await admin.getByLabel("Title", { exact: true }).fill(stem);
  await admin.getByLabel("Game", { exact: true }).fill("Minecraft");
  await admin
    .getByLabel("Description", { exact: true })
    .fill("Created by the post-deploy staging suite; cancelled after the run.");
  await admin.getByLabel("Starts (local wall time, YYYY-MM-DD HH:mm)").fill(window.startsAt);
  await admin.getByLabel("Ends (local wall time, YYYY-MM-DD HH:mm)").fill(window.endsAt);
  await admin.getByLabel("Timezone", { exact: true }).fill(window.timezone);
  await admin.getByLabel("Location", { exact: true }).fill("Staging lounge");
  await admin.getByLabel("Capacity (empty = unlimited)").fill(String(capacity));
  await admin.getByRole("button", { name: "Create draft", exact: true }).click();
  await expect(admin).toHaveURL(/\/admin\/events\/[0-9A-HJKMNP-TV-Z]{26}\?saved=1$/);
  const eventKey = new URL(admin.url()).pathname.split("/").at(-1);
  expect(eventKey).toBeDefined();
  expect(eventKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  return eventKey as string;
}

async function assertSavedDraft(
  admin: Page,
  eventKey: string,
  window: ReturnType<typeof eventFixtureWindow>,
): Promise<void> {
  await expect(admin.getByRole("heading", { name: "Status: draft", exact: true })).toBeVisible();
  await expect(admin.getByLabel("Starts (local wall time, YYYY-MM-DD HH:mm)")).toHaveValue(
    window.startsAt,
  );
  await expect(admin.getByLabel("Ends (local wall time, YYYY-MM-DD HH:mm)")).toHaveValue(
    window.endsAt,
  );
  await expect(admin.getByLabel("Timezone", { exact: true })).toHaveValue(window.timezone);
  const saved = admin.getByTestId("event-saved-review");
  await expect(saved).toContainText("Saved.");
  const review = saved.getByRole("link", {
    name: "Review the saved event before publishing",
    exact: true,
  });
  await expect(review).toBeVisible();
  await expect(review).toHaveAttribute("href", `/e/${eventKey}?review=1`);
}

async function publishDraft(admin: Page): Promise<void> {
  await admin.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(
    admin.getByRole("heading", { name: "Status: published", exact: true }),
  ).toBeVisible();
}

// Moderator owns the journey: a draft is created, published for the RSVP, and
// cancelled in `finally` so the fixture never lingers. Publishing and RSVP
// writes enqueue sync-event carriers (src/events/sync.ts), but with no
// SYNC_EVENT_QUEUE consumer pointed at the live guild there is no Discord
// write-back; the cancelled fixture doubles as the 410 case.
test("staging member RSVPs going on a fixture, then withdraws", async ({ browser, playwright }) => {
  test.slow();
  const moderator = await browser.newContext({ storageState: moderatorStorageState });
  const member = await browser.newContext({ storageState: memberStorageState });
  let eventKey: string | undefined;
  try {
    const admin = await moderator.newPage();
    const stem = `Staging E2E RSVP ${Date.now()}`;
    const window = eventFixtureWindow();
    eventKey = await createDraft(admin, stem, 10, window);
    await assertSavedDraft(admin, eventKey, window);
    await publishDraft(admin);

    // Standalone cookie storage cannot inherit either authenticated context.
    // https://playwright.dev/docs/api-testing#context-isolation
    // This step stays inside the fixture's try/finally: a feed assertion failure
    // still cancels this exact owned key, without creating another event.
    await test.step("published owned event appears in anonymous RSS and per-event ICS", async () => {
      const anonymous = await playwright.request.newContext({
        baseURL: stagingOrigin,
        storageState: emptyStorageState,
        timeout: 5_000,
      });
      try {
        const up = await anonymous.get("/up");
        expect(up.status()).toBe(200);
        const { revision } = (await up.json()) as {
          revision: { version_id: string; commit: string | null };
        };
        console.info("published-feed-fixture", JSON.stringify({ eventKey, revision }));

        const rss = await anonymous.get("/events.rss");
        expect(rss.status()).toBe(200);
        expect(rss.headers()["content-type"]).toBe("application/rss+xml; charset=utf-8");
        expect(rss.headers()["cache-control"]).toBe("max-age=300, public");
        expect(rss.headers()["set-cookie"] ?? null).toBeNull();
        const rssBody = await rss.text();
        expect(rssBody).toContain(`<guid isPermaLink="true">${stagingOrigin}/e/${eventKey}</guid>`);
        const rssItems = (rssBody.match(/<item>/g) ?? []).length;
        console.info("published-feed-rss", JSON.stringify({ eventKey, rssItems }));

        const ics = await anonymous.get(`/events/${eventKey}.ics`);
        expect(ics.status()).toBe(200);
        expect(ics.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
        expect(ics.headers()["cache-control"]).toBe("max-age=300, private");
        expect(ics.headers()["content-disposition"]).toBe(`attachment; filename="${eventKey}.ics"`);
        expect(ics.headers()["set-cookie"] ?? null).toBeNull();
        const body = await ics.text();
        expect(body).toContain("BEGIN:VCALENDAR");
        expect(body).toContain(`UID:${eventKey}@`);
        expect(body).toContain("STATUS:CONFIRMED");
        expect(body).toContain("END:VCALENDAR");
        expect((await anonymous.storageState()).cookies).toEqual([]);
        console.info("published-feed-ics", JSON.stringify({ eventKey, status: ics.status() }));
      } finally {
        await anonymous.dispose();
      }
    });

    const page = await member.newPage();
    await page.goto(`/e/${eventKey}`);
    await expect(page.getByRole("heading", { name: stem, exact: true })).toBeVisible();
    await expect(page.getByTestId("rsvp-going")).toBeVisible();
    const going = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${eventKey}/rsvp`) &&
        response.request().method() === "PUT",
    );
    await page.getByTestId("rsvp-going").click();
    const goingResponse = await going;
    expect(goingResponse.status()).toBe(201);
    await assertFreshPendingRsvp(page, goingResponse);
    await expect(page.getByTestId("rsvp-confirmed")).toContainText("You're in");
    await page.reload();
    await expect(page.getByTestId("rsvp-confirmed")).toContainText("You're in");
    const withdrawn = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${eventKey}/rsvp`) &&
        response.request().method() === "DELETE",
    );
    await page.getByTestId("rsvp-withdraw").click();
    expect((await withdrawn).status()).toBe(204);
    await expect(page.getByTestId("rsvp-going")).toBeVisible();
    await assertNoRsvpSyncNotes(page);
    await page.reload();
    await expect(page.getByTestId("rsvp-going")).toBeVisible();
    await expect(page.getByTestId("rsvp-confirmed")).toHaveCount(0);
  } finally {
    await cleanUpFixture(moderator, member, eventKey, false);
  }
});

test("staging member joins then leaves the waitlist on a capacity-1 fixture", async ({
  browser,
}) => {
  // Slow staging needs more than the 30s default: the re-sign below launches
  // two browsers, then the journey drives a full fixture lifecycle. 90s
  // covers that work; the re-sign's bounded 429 waits (two logins) get their
  // own budget on top (qa-login-retry.mjs).
  test.setTimeout(90_000 + qaLoginRetryBudgetMs(2));
  await loginQaIdentities();
  const moderator = await browser.newContext({ storageState: moderatorStorageState });
  const member = await browser.newContext({ storageState: memberStorageState });
  let eventKey: string | undefined;
  try {
    const admin = await moderator.newPage();
    const stem = `Staging E2E Waitlist ${Date.now()}`;
    const window = eventFixtureWindow();
    eventKey = await createDraft(admin, stem, 1, window);
    await assertSavedDraft(admin, eventKey, window);
    await publishDraft(admin);

    const seat = await moderator.request.put(`/events/${eventKey}/rsvp`, {
      data: { status: "going" },
      headers: { Origin: stagingOrigin },
    });
    expect(seat.status()).toBe(201);
    expect(((await seat.json()) as { data: { status: string } }).data.status).toBe("going");

    const page = await member.newPage();
    await page.goto(`/e/${eventKey}`);
    await expect(page.getByRole("heading", { name: stem, exact: true })).toBeVisible();
    await expect(page.getByTestId("event-going-count")).toContainText("1 of 1 going");
    await expect(page.getByTestId("event-full")).toContainText("This one's full.");
    await expect(page.getByTestId("waitlist-join")).toBeVisible();
    const joined = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${eventKey}/rsvp`) &&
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
        response.url().endsWith(`/events/${eventKey}/rsvp`) &&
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
  } finally {
    await cleanUpFixture(moderator, member, eventKey, true);
  }
});

test("staging waitlisted member is promoted when the seat holder withdraws", async ({
  browser,
}) => {
  // Same cost as the join + leave journey: a re-sign that launches two
  // browsers, then a full fixture lifecycle. Same timeout shape: 90s for the
  // work plus the re-sign's bounded 429 budget (two logins).
  test.setTimeout(90_000 + qaLoginRetryBudgetMs(2));
  await loginQaIdentities();
  const moderator = await browser.newContext({ storageState: moderatorStorageState });
  const member = await browser.newContext({ storageState: memberStorageState });
  let eventKey: string | undefined;
  try {
    const admin = await moderator.newPage();
    const stem = `Staging E2E Promotion ${Date.now()}`;
    const window = eventFixtureWindow();
    eventKey = await createDraft(admin, stem, 1, window);
    await assertSavedDraft(admin, eventKey, window);
    await publishDraft(admin);

    const seat = await moderator.request.put(`/events/${eventKey}/rsvp`, {
      data: { status: "going" },
      headers: { Origin: stagingOrigin },
    });
    expect(seat.status()).toBe(201);
    expect(((await seat.json()) as { data: { status: string } }).data.status).toBe("going");

    const page = await member.newPage();
    await page.goto(`/e/${eventKey}`);
    await expect(page.getByRole("heading", { name: stem, exact: true })).toBeVisible();
    await expect(page.getByTestId("event-going-count")).toContainText("1 of 1 going");
    await expect(page.getByTestId("event-full")).toContainText("This one's full.");
    const joined = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/events/${eventKey}/rsvp`) &&
        response.request().method() === "PUT",
    );
    await page.getByTestId("waitlist-join").click();
    expect((await joined).status()).toBe(201);
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await page.reload();
    await expect(page.getByTestId("waitlist-position")).toContainText("#1 in line");
    await expect(page.getByTestId("waitlist-claim")).toHaveCount(0);

    const withdrawn = await moderator.request.delete(`/events/${eventKey}/rsvp`, {
      headers: { Origin: stagingOrigin },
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
    await cleanUpFixture(moderator, member, eventKey, true);
  }
});
