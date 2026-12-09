import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { JOIN_ATTEMPT_PAGE_SIZE } from "../../src/admin/table-list";
import { KIT_ORIGIN, PARITY_VIEWPORTS, parityTargets } from "../kit-parity";
import { moderatorTest as test, withModeratorFixture } from "./moderator-fixture";

const list = "/admin/reconciliation";
const openKey = "e2e00000-0000-4000-8000-00000000a001";
const resolvedKey = "e2e00000-0000-4000-8000-00000000b001";
const open = `${list}/${openKey}`;
const resolved = `${list}/${resolvedKey}`;
const focusOutline = "rgb(255, 156, 54) solid 3px";
const detailFocusOutline = "rgb(255, 156, 54) solid 2px";
// The shared admin read-error view uses the same Ember focus role with a 3px offset.
const attendance = "/admin/attendance";

async function expectReadOnlyLayout(page: Page) {
  await expect(page.locator("main form, main a[href$='/resolve']")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const { size } of PARITY_VIEWPORTS) {
  test(`Kit Join attempts list without JavaScript at ${size.width}×${size.height}`, async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const path = "/admin/join-attempts";
    const discordId = `90000000000000${String(size.width).padStart(4, "0")}`;
    const requestPrefix = `synthetic-join-${size.width}-`;
    await withModeratorFixture(
      browser,
      "kit",
      size,
      async ({ page, sql, navigate, capture }) => {
        await sql`insert into join_attempts (outcome, source, request_id, discord_id, created_at)
          select 'rate_limited', 'Synthetic callback', ${requestPrefix} || n::text, ${discordId},
            now() - n * interval '1 millisecond'
          from generate_series(1, ${JOIN_ATTEMPT_PAGE_SIZE + 1}::int) as fixture(n)`;
        try {
          const query = page.getByRole("searchbox", { name: "Discord id or request id" });
          const outcome = page.getByRole("combobox", { name: "Outcome" });
          const filter = page.getByRole("button", { name: "Filter" });
          const params = new URLSearchParams({ q: discordId, outcome: "rate_limited" });
          const filteredUrl = `${KIT_ORIGIN}${path}?${params}`;
          const pageUrl = (number: number) =>
            `${KIT_ORIGIN}${path}?${new URLSearchParams({ page: String(number), outcome: "rate_limited", q: discordId })}`;
          const region = page.getByTestId("join-attempts-table-scroll");
          const rows = region.locator("tbody tr");
          const pinned = region.getByRole("columnheader", { name: "Outcome" });
          const pages = page.getByRole("navigation", { name: "Join attempt pages" });
          const next = pages.getByRole("link", { name: "Next" });
          const previous = pages.getByRole("link", { name: "Previous" });

          await navigate(path, 200, "Join attempts");
          await expect(rows.first().getByText(`${requestPrefix}1`, { exact: true })).toBeVisible();
          // All styling changes are anchored to the section's generated
          // scope. Removing it exposes the same markup with the base CSS.
          const section = page.getByRole("region", { name: "Join attempts", exact: true });
          await section.evaluate((element) => element.removeAttribute("class"));
          await expect(filter).toHaveCSS("text-transform", "uppercase");
          await expect(pinned).toHaveCSS("position", "static");
          await capture("join-attempts-before");

          await navigate(path, 200, "Join attempts");
          await page.evaluate(() => document.fonts.ready);
          await expect(filter).toHaveCSS("text-transform", "none");
          await expect(pinned).toHaveCSS("position", "sticky");
          await expect(rows.first()).toContainText(discordId);
          // The pinned outcome stays on one line instead of breaking mid-word.
          const outcomeLink = rows.first().getByRole("link");
          const outcomeLines = await outcomeLink.evaluate((element) => {
            const text = document.createRange();
            text.selectNodeContents(element);
            return text.getClientRects().length;
          });
          expect(outcomeLines).toBe(1);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
          await capture("join-attempts-populated");

          await query.focus();
          await expect(query).toHaveCSS("outline", "rgb(255, 156, 54) solid 2px");
          for (const control of [outcome, filter, region]) {
            await page.keyboard.press("Tab");
            await expect(control).toBeFocused();
            await expect(control).toHaveCSS("outline", "rgb(255, 156, 54) solid 2px");
          }
          if (size.width === 390) {
            const start = await region.evaluate((element) => element.scrollLeft);
            const pinnedStart = (await pinned.boundingBox())!.x;
            await page.keyboard.press("ArrowRight");
            await expect
              .poll(() => region.evaluate((element) => element.scrollLeft))
              .toBeGreaterThan(start);
            await expect
              .poll(async () => Math.abs((await pinned.boundingBox())!.x - pinnedStart))
              .toBeLessThan(1);
            await capture("join-attempts-keyboard-scroll");
          }
          const rowLink = rows.first().getByRole("link");
          await page.keyboard.press("Tab");
          await expect(rowLink).toBeFocused();
          await expect(rowLink).toHaveCSS("outline", "rgb(255, 156, 54) solid 2px");

          await query.fill(`${requestPrefix}1`);
          await outcome.selectOption("rate_limited");
          await filter.press("Enter");
          await expect(rows).toHaveCount(1);
          await expect(rows.first().getByText(`${requestPrefix}1`, { exact: true })).toBeVisible();
          await expect(query).toHaveValue(`${requestPrefix}1`);
          await expect(outcome).toHaveValue("rate_limited");
          await expect(next).toHaveCount(0);
          await capture("join-attempts-filtered");

          await query.fill(requestPrefix);
          await filter.press("Enter");
          await expect(page.getByTestId("join-attempts-empty")).toHaveText("No join attempts.");
          await expect(query).toHaveValue(requestPrefix);
          await capture("join-attempts-empty");

          await query.fill(discordId);
          await filter.press("Enter");
          await expect(page).toHaveURL(filteredUrl);
          await expect(rows).toHaveCount(JOIN_ATTEMPT_PAGE_SIZE);
          await expect(previous).toHaveCount(0);
          await next.press("Enter");
          await expect(page).toHaveURL(pageUrl(2));
          await expect(pages).toContainText("Page 2");
          await expect(rows).toHaveCount(1);
          await expect(rows.first()).toContainText(`${requestPrefix}${JOIN_ATTEMPT_PAGE_SIZE + 1}`);
          await expect(next).toHaveCount(0);
          await capture("join-attempts-page-2");
          await previous.press("Enter");
          await expect(page).toHaveURL(pageUrl(1));
          await expect(rows).toHaveCount(JOIN_ATTEMPT_PAGE_SIZE);
        } finally {
          await sql`delete from join_attempts where discord_id = ${discordId}`;
        }
      },
      { javaScriptEnabled: false },
    );
  });
}

for (const { size } of PARITY_VIEWPORTS) {
  test(`moderator attendance states at ${size.width}×${size.height}`, async ({ browser }) => {
    test.setTimeout(60_000);
    await withModeratorFixture(browser, "kit", size, async ({ page, navigate, capture }) => {
      await navigate(attendance, 200, "Event attendance");
      await expectReadOnlyLayout(page);
      await expect(page.getByText("Read-only preview with synthetic data.")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Sample raid night" })).toBeVisible();
      await expect(page.locator("main time")).toHaveText([
        "2026-11-07 18:45:00 UTC",
        "2026-11-07 21:15:00 UTC",
      ]);
      await expect(
        page.getByText("2 participants reached the 10-minute attendance threshold."),
      ).toBeVisible();
      const table = page.getByRole("table", { name: "Recorded participation" });
      await expect(table.getByRole("rowheader")).toHaveText([
        "Sample participant 1",
        "Sample participant 2",
        "Sample participant 3",
      ]);
      await expect(table.getByRole("cell")).toHaveText(["42", "2", "11", "1", "9", "1"]);
      expect(await page.content()).not.toMatch(/10000000000000000[1-3]|test-raid-night-1/);
      expect((await new AxeBuilder({ page }).include("main").analyze()).violations).toEqual([]);
      await capture("attendance-authorized");
    });
    await withModeratorFixture(
      browser,
      "kit",
      size,
      async ({ page, navigate, capture }) => {
        await navigate(attendance, 403, "You do not have access to this");
        await expect(page.getByRole("table", { name: "Recorded participation" })).toHaveCount(0);
        expect(await page.content()).not.toContain("Sample participant");
        await capture("attendance-unauthorized");
      },
      { moderator: false },
    );
    await withModeratorFixture(browser, "hono", size, async ({ page, navigate, capture }) => {
      await navigate(attendance, 404, "We cannot find that page");
      expect(await page.content()).not.toContain("Sample participant");
      await capture("attendance-disabled");
    });
  });
}

test("moderator attendance sends signed-out visitors to sign-in before showing data", async ({
  request,
}) => {
  const response = await request.get(new URL(attendance, KIT_ORIGIN).href, { maxRedirects: 0 });
  expect(response.status()).toBe(302);
  expect(response.headers().location).toBe("/auth/discord?next=%2Fadmin%2Fattendance");
  expect(response.headers()["cache-control"]).toMatch(/\bno-store\b/);
  expect(await response.text()).not.toContain("Sample participant");
});

// Comparison captures, not visual baselines or replacements for existing axe gates.
for (const { name } of parityTargets()) {
  for (const { size } of PARITY_VIEWPORTS) {
    test(`${name} moderator dashboard at ${size.width}×${size.height}`, async ({ browser }) => {
      await withModeratorFixture(browser, name, size, async ({ page, navigate, capture }) => {
        await navigate("/admin", 200, "Moderation");
        await expectReadOnlyLayout(page);
        const reconciliation = page.getByRole("link", { name: "Reconciliation" });
        await expect(reconciliation).toHaveCount(name === "kit" ? 1 : 0);
        if (name === "kit") {
          const audit = await new AxeBuilder({ page }).include("main .facts").analyze();
          expect(audit.violations).toEqual([]);
        }
        await capture("dashboard");
      });
    });
  }
}

for (const { size } of PARITY_VIEWPORTS) {
  test(`Kit audited reconciliation at ${size.width}×${size.height}`, async ({ browser }) => {
    test.setTimeout(120_000);
    await withModeratorFixture(browser, "kit", size, async ({ page, sql, navigate, capture }) => {
      async function check(name: string, path: string, status: number, heading: string) {
        await navigate(path, status, heading);
        const detail = status === 200 && (path === open || path === resolved);
        if (name === "open") {
          await expect(page.getByRole("combobox", { name: "Resolution" })).toBeVisible();
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        } else {
          await expectReadOnlyLayout(page);
        }
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
        const back = path === list ? "Back to the dashboard" : "Back to reconciliation";
        await expect(page.getByRole("link", { name: back, exact: true })).toBeVisible();
        await capture(`reconciliation-${name}`);
        await page.keyboard.press("Tab");
        for (const link of await page.getByRole("link", { name: /^(Back to|Retry)/ }).all()) {
          await link.focus();
          const ember = detail || status >= 400;
          await expect(link).toHaveCSS("outline", ember ? detailFocusOutline : focusOutline);
          if (status >= 400) await expect(link).toHaveCSS("outline-offset", "3px");
        }
      }

      async function expectDetail(key: string, status: "Open" | "Resolved", days: number) {
        const main = page.getByRole("main");
        await expect(main.getByText(status, { exact: true })).toBeVisible();
        await expect(main.locator("code")).toHaveText(key);
        const times = main.locator("time");
        await expect(times).toHaveCount(days);
        for (let day = 1; day <= days; day++) {
          const time = times.nth(day - 1);
          await expect(time).toHaveText(`2030-01-0${day} 00:00:00`);
          await expect(time).toHaveAttribute("datetime", `2030-01-0${day}T00:00:00.000Z`);
          expect(await time.evaluate((el) => el.getClientRects().length)).toBe(1);
        }
      }

      // Use a native form navigation so the built Worker sees a browser Origin.
      async function submitFixture(
        value: string,
        status: number,
        heading: string,
        captureName: string,
      ) {
        const [response] = await Promise.all([
          page.waitForNavigation(),
          page.evaluate(
            ({ action, value }) => {
              const form = document.createElement("form");
              form.method = "post";
              form.action = action;
              const field = document.createElement("input");
              field.name = "resolution";
              field.value = value;
              form.appendChild(field);
              document.body.appendChild(form);
              form.submit();
            },
            { action: open, value },
          ),
        ]);
        expect(response?.status()).toBe(status);
        await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
        await expectReadOnlyLayout(page);
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
        await capture(`reconciliation-${captureName}`);
      }

      expect(await sql`select 1 from bot_reconciliation_intents limit 1`).toHaveLength(0);
      const receipts = () => sql`
        select causer_id, properties from activity_log
        where description = 'bot-reconciliation.resolve' and subject_id = ${openKey}
        order by id`;
      const priorReceipts = (await receipts()).length;
      await check("empty", list, 200, "Reconciliation");
      await expect(page.getByText("No open intents recorded.")).toBeVisible();
      await expect(page.getByText("No resolved intents recorded.")).toBeVisible();
      await expect(page.getByRole("table")).toHaveCount(0);
      const scrollHint = "Focus the table and use the arrow keys to scroll sideways.";
      await expect(page.getByText(scrollHint, { exact: true })).toHaveCount(0);
      await sql`insert into bot_reconciliation_intents
        (idempotency_key, verb, subject, attempts, first_seen_at, last_attempt_at, resolved_at, resolution)
        values (${openKey}, 'event.upsert', 'synthetic_open', 2, '2030-01-01T00:00:00Z', '2030-01-02T00:00:00Z', null, null),
          (${resolvedKey}, 'announcement.post', 'synthetic_resolved', 1, '2030-01-01T00:00:00Z', '2030-01-02T00:00:00Z', '2030-01-03T00:00:00Z', 'superseded')`;
      try {
        await check("populated", list, 200, "Reconciliation");
        await expect(page.locator("main h2")).toHaveText(["Open intents", "Recently resolved"]);
        const lists = [
          {
            name: "Open intents",
            href: open,
            dateHeader: "First recorded (UTC)",
            day: "2030-01-01",
            stateHeader: "Last outcome",
            state: "—",
            captureName: "open",
          },
          {
            name: "Recently resolved",
            href: resolved,
            dateHeader: "Resolved (UTC)",
            day: "2030-01-03",
            stateHeader: "Resolution",
            state: "Superseded",
            captureName: "resolved",
          },
        ];
        for (const { name, href, dateHeader, day, stateHeader, state, captureName } of lists) {
          const region = page.getByRole("region", { name });
          const link = region.getByRole("link");
          await expect(link).toHaveAttribute("href", href);
          await expect(region.getByRole("columnheader")).toHaveText([
            "Change",
            dateHeader,
            "Subject",
            stateHeader,
          ]);
          await expect(region.getByRole("cell", { name: state, exact: true })).toBeVisible();
          const time = region.locator("time");
          await expect(time).toHaveText(`${day} 00:00:00`);
          await expect(time).toHaveAttribute("datetime", `${day}T00:00:00.000Z`);

          await page.keyboard.press("Tab");
          await expect(region).toBeFocused();
          await expect(region).toHaveAccessibleDescription(scrollHint);
          await expect(region).toHaveCSS("outline-color", "rgb(255, 156, 54)");
          await expect(region).toHaveCSS("outline-style", "solid");
          if (size.width === 390) {
            await expect(
              page.getByText(scrollHint, { exact: true }).filter({ visible: true }),
            ).toHaveCount(2);
            const start = await region.evaluate((el) => el.scrollLeft);
            await page.keyboard.press("ArrowRight");
            await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(start);
          }
          await capture(`reconciliation-focus-${captureName}`);
          await page.keyboard.press("Tab");
          await expect(link).toBeFocused();
          await expect(link).toHaveCSS("outline", focusOutline);
        }
        await check("open", open, 200, "event.upsert");
        await expectDetail(openKey, "Open", 2);
        await expect(page.getByText("Delivery was not confirmed.")).toBeVisible();
        await page.keyboard.press("Tab");
        const resolution = page.getByRole("combobox", { name: "Resolution" });
        await expect(resolution).toBeFocused();
        await expect(resolution).toHaveCSS("outline", detailFocusOutline);
        await capture("reconciliation-focus-resolution");
        await page.keyboard.press("Tab");
        const stamp = page.getByRole("button", { name: "Stamp resolved" });
        await expect(stamp).toBeFocused();
        await expect(stamp).toHaveCSS("outline", detailFocusOutline);
        await stamp.scrollIntoViewIfNeeded();
        await capture("reconciliation-open-form");
        await check("resolved", resolved, 200, "announcement.post");
        await expectDetail(resolvedKey, "Resolved", 3);
        await expect(
          page.getByText("Read-only. Resolved keys stay as audit evidence."),
        ).toBeVisible();
        await expect(page.getByText("Superseded")).toBeVisible();
        await check("missing", `${list}/not-a-key`, 404, "Reconciliation record not found");
        await submitFixture("unknown", 400, "Resolution not recorded", "invalid-resolution");
        await expect(page.getByRole("link", { name: "Review the record" })).toHaveAttribute(
          "href",
          open,
        );
        // Fail the second list, detail and resolution receipts, not the open list read.
        await sql.begin(async (tx) => {
          await tx`create function e2e_reconciliation_receipt_fail() returns trigger language plpgsql as $$
            begin
              if new.causer_id = '900000000000009101' and (
                (new.description = 'bot-reconciliation.read' and new.event in ('list_resolved', 'view'))
                or new.description = 'bot-reconciliation.resolve'
              ) then raise exception 'synthetic receipt failure'; end if;
              return new;
            end $$`;
          await tx`create trigger e2e_reconciliation_receipt_fail before insert on activity_log
            for each row execute function e2e_reconciliation_receipt_fail()`;
        });
        for (const [name, path] of [
          ["list-unavailable", list],
          ["detail-unavailable", open],
        ] as const) {
          await check(name, path, 503, "Admin temporarily unavailable");
          await expect(page.getByText("Retry loading")).toHaveAttribute("href", path);
          await expect(page.locator("body")).not.toContainText(
            /synthetic_open|synthetic_resolved|synthetic receipt failure/,
          );
        }
        await submitFixture("confirmed", 503, "Admin temporarily unavailable", "write-unavailable");
        await expect(page.locator("body")).not.toContainText(
          /synthetic_open|synthetic receipt failure/,
        );
        expect(
          await sql`select resolution from bot_reconciliation_intents where idempotency_key = ${openKey}`,
        ).toEqual([{ resolution: null }]);
        expect(await receipts()).toHaveLength(priorReceipts);
        await sql`drop trigger e2e_reconciliation_receipt_fail on activity_log`;

        await withModeratorFixture(
          browser,
          "kit",
          size,
          async ({ page: nativePage, navigate: nativeNavigate }) => {
            await nativeNavigate(open, 200, "event.upsert");
            await nativePage
              .getByRole("combobox", { name: "Resolution" })
              .selectOption("confirmed");
            const saved = nativePage.waitForResponse(
              (response) => response.request().method() === "POST",
            );
            await nativePage.getByRole("button", { name: "Stamp resolved" }).click();
            const response = await saved;
            expect(response.status()).toBe(303);
            expect(response.headers().location).toBe(open);
            await expect(nativePage.getByText("Confirmed", { exact: true })).toBeVisible();
            await expect(nativePage.locator("main form")).toHaveCount(0);
          },
          { javaScriptEnabled: false },
        );

        await navigate(open, 200, "event.upsert");
        const conclusion = page.getByText("Confirmed", { exact: true });
        await expect(conclusion).toBeVisible();
        await expectReadOnlyLayout(page);
        await conclusion.scrollIntoViewIfNeeded();
        await capture("reconciliation-recorded-resolution");

        await submitFixture("not_applied", 409, "Resolution not recorded", "stale-resolution");
        await expect(page.getByRole("link", { name: "Review the record" })).toHaveAttribute(
          "href",
          open,
        );
        expect((await receipts()).slice(priorReceipts)).toEqual([
          {
            causer_id: "900000000000009101",
            properties: { resolution: { before: null, after: "confirmed" } },
          },
        ]);
        await navigate(list, 200, "Reconciliation");
        await expect(page.getByText("No open intents recorded.")).toBeVisible();
        await expect(page.getByRole("region", { name: "Open intents" })).toHaveCount(0);
        await expect(
          page.getByRole("region", { name: "Recently resolved" }).getByRole("link"),
        ).toHaveCount(2);
      } finally {
        // Keep append-only receipts until the disposable CI database is destroyed.
        await sql.begin(async (tx) => {
          await tx`drop trigger if exists e2e_reconciliation_receipt_fail on activity_log`;
          await tx`drop function if exists e2e_reconciliation_receipt_fail()`;
          await tx`delete from bot_reconciliation_intents where idempotency_key in (${openKey}, ${resolvedKey})`;
        });
      }
    });
  });
}
