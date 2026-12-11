import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { withKitOfflineBrowser } from "./kit-offline-browser.mjs";

const slug = "example-game";
const body = "Great co-op puzzles.";
const publicReview = "23a81fe4-04fc-4826-9359-b321049b6503";
const viewport = { width: 390, height: 844 };

const fixturePage = `<script>
  import GamePage from '../games/[slug]/+page.svelte';
  let { data } = $props();
</script>
<GamePage data={data} />`;

const fixtureLoad = `
  import { reviewNotice } from '../../../../src/games/review-view';
  export function load({ url }) {
    const outcome = url.searchParams.get('review');
    return {
      name: 'Example Game', slug: '${slug}',
      search: { title: 'Example Game', description: 'A co-op puzzle game.' },
      jsonLd: '{}', platforms: ['PC'], genres: ['Puzzle'], related: [],
      crossplay: { href: '/tools/crossplay' },
      reviewNotice: reviewNotice(outcome),
      reviews: {
        score: { average: 4.5, count: 3 },
        reviews: [{ id: '${publicReview}', rating: 5, body: 'Great with friends.', createdAt: '2026-11-20T12:00:00Z' }],
        writer: true,
        own: outcome ? { id: 'my-review', status: 'pending', rating: 3, body: ${JSON.stringify(body)} } : null,
      },
    };
  }
`;

async function assertVisibleFocus(control) {
  await expect(control).toBeFocused();
  await expect(control).toBeInViewport({ ratio: 1 });
  assert.ok(
    await control.evaluate((element) => {
      const style = getComputedStyle(element);
      const { x, y, width, height } = element.getBoundingClientRect();
      return (
        element.matches(":focus-visible") &&
        style.outlineStyle !== "none" &&
        Number.parseFloat(style.outlineWidth) >= 2 &&
        element.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      );
    }),
    "keyboard focus has an outline and sits above any overlapping content",
  );
}

export async function checkMobileReviewKeyboard() {
  const evidence = process.env.KIT_CALENDAR_EVIDENCE_DIR;
  const directory = evidence && join(evidence, "game-reviews");
  if (directory) await mkdir(directory, { recursive: true });

  await withKitOfflineBrowser(
    { page: fixturePage, pageServer: fixtureLoad, searches: ["?review=saved", "?review=reported"] },
    async ({ page, html, open }) => {
      assert.match(html, /Member reviews/);
      await page.setViewportSize(viewport);
      const fixtureUrl = new URL(page.url());
      const formUrl = new URL(`/game-reviews/${slug}/form`, fixtureUrl).href;
      const submissions = [];
      // Complete the native navigation without a session or review store.
      // Result pages below use the real review notice resolver.
      await page.route(formUrl, (route) => {
        const request = route.request();
        submissions.push({
          method: request.method(),
          data: Object.fromEntries(new URLSearchParams(request.postData())),
        });
        return route.fulfill({ contentType: "text/plain", body: "Fixture form received" });
      });

      const section = page.getByRole("region", { name: "Member reviews" });
      const radio = (name) => section.getByRole("radio", { name, exact: true });
      const button = (name) => section.getByRole("button", { name, exact: true });
      const reviewText = section.getByRole("textbox", { name: "Short review (optional)" });
      const consent = section.getByRole("checkbox", {
        name: /I agree to publish.*game-reviews\/example-game/,
      });
      const status = section.getByRole("status");
      const press = (key) => page.keyboard.press(key);
      const tabTo = async (target) => {
        await press("Tab");
        await assertVisibleFocus(target);
      };
      const capture = async (state) => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (directory)
          await page.screenshot({
            path: join(directory, `keyboard-${state}-${viewport.width}.png`),
          });
      };
      const submit = async () => {
        await Promise.all([page.waitForURL(formUrl, { timeout: 5000 }), press("Enter")]);
      };
      const showResult = async (outcome, message) => {
        await page.goto(new URL(`?review=${outcome}#reviews`, fixtureUrl).href);
        await expect(status).toHaveText(message);
        await expect(status).toBeInViewport({ ratio: 1 });
      };

      await open("");
      await tabTo(page.getByRole("link", { name: "Skip to content" }));
      await press("Enter");
      await tabTo(radio("1"));
      await press("ArrowRight");
      await press("ArrowRight");
      await expect(radio("3")).toBeChecked();
      await assertVisibleFocus(radio("3"));
      await capture("rating-focus");

      await tabTo(reviewText);
      await page.keyboard.type(body);
      await tabTo(consent);
      await tabTo(button("Publish review"));
      await press("Enter");
      await assertVisibleFocus(consent);
      assert.ok(await consent.evaluate((element) => element.validity.valueMissing));
      await capture("consent-required");
      await press("Space");
      await expect(consent).toBeChecked();
      await tabTo(button("Publish review"));
      await submit();
      assert.deepEqual(submissions, [
        { method: "POST", data: { action: "save", rating: "3", body, consent: "yes" } },
      ]);

      await showResult("saved", "Review saved. It appears here once a moderator approves it.");
      await expect(
        section.getByText("Waiting for a moderator. It is not public yet."),
      ).toBeVisible();
      await expect(reviewText).toHaveValue(body);
      await capture("review-saved");

      await tabTo(radio("3"));
      await tabTo(reviewText);
      await tabTo(consent);
      await tabTo(button("Update review"));
      await tabTo(section.getByText("Delete my review", { exact: true }));
      await tabTo(section.locator("summary", { hasText: /^Report$/ }));
      await press("Enter");
      const reason = section.getByRole("combobox", { name: "Reason" });
      await tabTo(reason);
      await tabTo(button("Send report"));
      await press("Enter");
      await assertVisibleFocus(reason);
      assert.ok(await reason.evaluate((element) => element.validity.valueMissing));
      await press("ArrowDown");
      await expect(reason).toHaveValue("spam");
      await capture("report-reason-focus");
      await tabTo(button("Send report"));
      await submit();
      assert.equal(submissions.length, 2);
      assert.deepEqual(submissions[1], {
        method: "POST",
        data: { action: "report", review: publicReview, reason: "spam" },
      });

      await showResult("reported", "Thanks. A moderator will look at your report.");
      await capture("report-sent");
    },
  );
}
