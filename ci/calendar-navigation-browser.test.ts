import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import { registerCalendarBackSearch } from "../test/helpers/calendar-back-search";
import {
  GAME_ORIGIN,
  gameRecoveryFixture,
  gameRow,
  kitCalendarStyles,
} from "../test/helpers/calendar-game-recovery";
import {
  firstPageName,
  hidePastName,
  lastPageName,
  navigationRouteFixture,
} from "../test/helpers/calendar-navigation-acceptance";

let defaultBrowser: Browser;
let context: BrowserContext | undefined;
beforeAll(async () => {
  defaultBrowser = await chromium.launch({ headless: true });
});
afterEach(async () => {
  await context?.close();
  context = undefined;
});
afterAll(async () => {
  await defaultBrowser?.close();
});
beforeEach(() => __resetAnonEventCacheForTests());
const publicRoot = resolve("public");
const entry = "/events?game=Chess&past=1&page=2";

async function open(
  path = entry,
  width = 390,
  javaScriptEnabled = true,
  render?: ReturnType<typeof navigationRouteFixture>["request"],
  { blockFonts = false, browser = defaultBrowser, calendarCssSuffix = "" } = {},
) {
  const fixture = navigationRouteFixture();
  const requests: { path: string; fragment: boolean; method: string }[] = [];
  const errors: string[] = [];
  const forbidden: string[] = [];
  let fail = false;
  context = await browser.newContext({
    javaScriptEnabled,
    viewport: { width, height: width <= 430 ? 844 : 800 },
    serviceWorkers: "block",
    timezoneId: "UTC",
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== GAME_ORIGIN) {
      forbidden.push(url.origin);
      return route.abort();
    }
    if (blockFonts && url.pathname.startsWith("/fonts/")) {
      return route.abort();
    }
    if (url.pathname === "/events") {
      const fragment = request.headers()["x-two-island"] === "events-calendar";
      requests.push({ path: url.pathname + url.search, fragment, method: request.method() });
      if (fail && fragment) {
        fail = false;
        return route.fulfill({ status: 503, contentType: "text/html", body: "Unavailable" });
      }
      const response = await (render ?? fixture.request)(url.pathname + url.search, fragment);
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    }
    const style = kitCalendarStyles.get(url.pathname);
    if (style !== undefined) {
      const suffix = style.includes(".schedule-month-hint") ? calendarCssSuffix : "";
      return route.fulfill({ contentType: "text/css", body: style + suffix });
    }
    const file = resolve(publicRoot, `.${url.pathname}`);
    if (!file.startsWith(`${publicRoot}/`) || !existsSync(file))
      return route.fulfill({ status: 404, body: "" });
    const type: Record<string, string> = {
      ".js": "text/javascript",
      ".css": "text/css",
      ".svg": "image/svg+xml",
      ".woff2": "font/woff2",
      ".png": "image/png",
    };
    return route.fulfill({
      contentType: type[extname(file)] ?? "application/octet-stream",
      body: readFileSync(file),
    });
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(GAME_ORIGIN + path);
  await page.getByTestId("events-game-filter").waitFor();
  await page.evaluate("window.__navigationDocument = true");
  return {
    page,
    requests,
    fixture,
    errors,
    forbidden,
    failNext: () => {
      fail = true;
    },
  };
}
async function keys(page: Page) {
  return page
    .locator('[data-testid="events-list"] [data-testid="event-card"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-event-key")));
}
async function pastVisible(page: Page) {
  return page.getByText("Past navigation gathering 0", { exact: true }).isVisible();
}
async function snapshot(page: Page) {
  return {
    url: page.url(),
    keys: await keys(page),
    past: await pastVisible(page),
    history: await page.evaluate(() => history.length),
    canonical: await page.locator('link[rel="canonical"]').getAttribute("href"),
  };
}
async function usableFocus(page: Page) {
  expect(
    await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (
        !el ||
        el === document.body ||
        !el.isConnected ||
        el.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      return el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    }),
  ).toBe(true);
}
async function capture(page: Page, name: string) {
  const dir = process.env.NAVIGATION_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const pager = page.getByTestId("events-pager");
  if (await pager.count()) await pager.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(dir, `${name}.png`) });
}
function clean(journey: Awaited<ReturnType<typeof open>>, documents = 1) {
  expect(journey.errors).toEqual([]);
  expect(journey.forbidden).toEqual([]);
  expect(journey.requests.every((r) => r.method === "GET")).toBe(true);
  expect(journey.requests.filter((r) => !r.fragment)).toHaveLength(documents);
}

async function listItemKeys(list: Locator) {
  return list
    .getByRole("listitem")
    .getByTestId("event-card")
    .evaluateAll((cards) => cards.map((card) => card.getAttribute("data-event-key")));
}

describe("Kit: Calendar list semantics in Chromium", () => {
  for (const width of [1280, 390]) {
    it(`${width}: named event lists preserve keyboard navigation and omit empty lists`, async () => {
      const journey = await open("/events?game=Chess&page=2", width);
      const { page } = journey;
      const upcoming = page.getByTestId("events-list");
      const firstDay = upcoming.getByRole("list", { name: /1 May/ });
      const secondDay = upcoming.getByRole("list", { name: /2 May/ });
      const drawer = page.getByTestId("events-past-list");
      const past = page.getByRole("list", { name: "Past events", exact: true });
      const toggle = page.getByTestId("events-past-toggle");
      const show = toggle.and(page.getByRole("link", { name: "Show past events" }));
      const hide = toggle.and(page.getByRole("link", { name: hidePastName }));
      const evidence =
        process.env.KIT_CALENDAR_LIST_EVIDENCE_DIR ??
        (process.env.GITHUB_ACTIONS === "true" ? "artifacts/a11y/kit-calendar-lists" : undefined);
      if (evidence) mkdirSync(evidence, { recursive: true });

      expect(await upcoming.getByRole("list").count()).toBe(2);
      for (const [list, start, count] of [
        [firstDay, 21, 4],
        [secondDay, 25, 16],
      ] as const) {
        expect(await list.getAttribute("role")).toBe("list");
        expect(await listItemKeys(list)).toEqual(
          Array.from({ length: count }, (_, i) => `navigation-${start + i}`),
        );
      }
      expect(await drawer.count()).toBe(0);
      expect(
        await upcoming.getByRole("link", { name: "Navigation gathering 21" }).getAttribute("href"),
      ).toBe("/e/navigation-21");
      const lastCard = upcoming.getByTestId("event-card").last();
      await lastCard.getByRole("link", { name: "Navigation gathering 40" }).focus();
      for (const target of [
        lastCard.getByTestId("signin"),
        page.getByTestId("events-pager-first"),
        page.getByTestId("events-pager-prev"),
        page.getByTestId("events-pager-next"),
        page.getByTestId("events-pager-last"),
        show,
      ]) {
        await page.keyboard.press("Tab");
        expect(await target.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
      }
      if (evidence) await page.screenshot({ path: resolve(evidence, `${width}-closed.png`) });
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.get("past")).toBe("1");
      expect(await hide.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
      expect(await drawer.getAttribute("role")).toBe("list");
      expect(await past.count()).toBe(1);
      expect(await listItemKeys(past)).toEqual(
        Array.from({ length: 20 }, (_, i) => `past-navigation-${i}`),
      );
      expect(await past.evaluate((list) => getComputedStyle(list).listStyleType)).toBe("none");
      expect(await drawer.getByTestId("signin").count()).toBe(0);
      const firstPast = past.getByRole("link", {
        name: "Past navigation gathering 0",
        exact: true,
      });
      expect(await firstPast.getAttribute("href")).toBe("/e/past-navigation-0");
      await page.keyboard.press("Tab");
      expect(await firstPast.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
      if (evidence) {
        writeFileSync(
          resolve(evidence, `${width}-lists.yml`),
          `${await upcoming.ariaSnapshot()}\n${await past.ariaSnapshot()}\n`,
        );
        const after = await page.screenshot({ path: resolve(evidence, `${width}-open-after.png`) });
        await past.evaluate((list) => {
          list.removeAttribute("role");
          list.removeAttribute("aria-labelledby");
        });
        const before = await drawer.evaluate((list) => list.getAttribute("aria-labelledby"));
        expect(before).toBeNull();
        const baseImage = await page.screenshot({
          path: resolve(evidence, `${width}-open-before.png`),
        });
        expect(baseImage.equals(after)).toBe(true);
      }

      await page.keyboard.press("Shift+Tab");
      expect(await hide.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.has("past")).toBe(false);
      expect(await show.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
      expect(await drawer.count()).toBe(0);
      expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
        game: "Chess",
        page: "2",
      });
      expect(journey.requests.filter((r) => r.fragment)).toHaveLength(2);

      await page.goto(`${GAME_ORIGIN}/events?game=Go&past=1`);
      expect(await upcoming.getByRole("listitem").count()).toBe(1);
      expect(await drawer.count()).toBe(0);
      expect(await toggle.count()).toBe(0);
      if (evidence) {
        await upcoming.scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(evidence, `${width}-no-past.png`) });
      }

      await page.goto(`${GAME_ORIGIN}/events?game=Go&q=Missing&past=1`);
      const miss = page.getByTestId("events-empty-search");
      expect(await miss.isVisible()).toBe(true);
      expect(await upcoming.count()).toBe(0);
      expect(await drawer.count()).toBe(0);
      expect(await toggle.count()).toBe(0);
      if (evidence) {
        await miss.scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(evidence, `${width}-no-results.png`) });
      }
      clean(journey, 3);
    });
  }
});

async function renderBadgeSchedule(path: string) {
  const fixture = gameRecoveryFixture({
    upcomingRows: [
      {
        ...gameRow(1, "Chess"),
        title: "Cooperative expedition",
        startsAt: new Date("2099-05-04T20:00:00Z"),
        endsAt: new Date("2099-05-10T22:00:00Z"),
      },
      {
        ...gameRow(2, "Chess"),
        title: "Chess tournament",
        startsAt: new Date("2099-05-05T22:00:00Z"),
        endsAt: new Date("2099-05-05T23:00:00Z"),
        status: "cancelled",
      },
    ],
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-05-05T21:00:00Z"));
  return fixture.render(path).finally(() => vi.useRealTimers());
}

async function inspectCalendarGridBadges(page: Page, expectSingleLineLive: boolean) {
  const badges = page.locator("[data-cal-jump] .schedule-badge");
  const texts = await badges.allTextContents();
  expect(texts).toHaveLength(8);
  expect(texts.filter((text) => text === "Happening now")).toHaveLength(7);
  const tuesday = page.locator('td[data-date="2099-05-05"] [data-cal-jump] .schedule-badge');
  expect(await tuesday.allTextContents()).toEqual(["Happening now", "Cancelled"]);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  return badges.evaluateAll((nodes, requireSingleLine) => {
    const pageOverflows = document.documentElement.scrollWidth > window.innerWidth;
    const items = nodes.map((node) => {
      const badge = node as HTMLElement;
      const text = Array.from(badge.childNodes).find(
        (child): child is Text => child instanceof Text && child.data.trim() !== "",
      );
      if (!text) throw new Error("Missing calendar badge text");
      const box = badge.getBoundingClientRect();
      const chip = badge.closest("[data-cal-jump]") as HTMLElement | null;
      const cell = badge.closest("td") as HTMLElement | null;
      if (!chip || !cell) throw new Error("Badge missing calendar chip or cell");
      const chipBox = chip.getBoundingClientRect();
      const chipStyle = getComputedStyle(chip);
      const chipInnerLeft =
        chipBox.left + parseFloat(chipStyle.borderLeftWidth) + parseFloat(chipStyle.paddingLeft);
      const chipInnerRight =
        chipBox.right - parseFloat(chipStyle.borderRightWidth) - parseFloat(chipStyle.paddingRight);
      const chipInnerTop =
        chipBox.top + parseFloat(chipStyle.borderTopWidth) + parseFloat(chipStyle.paddingTop);
      const chipInnerBottom =
        chipBox.bottom -
        parseFloat(chipStyle.borderBottomWidth) -
        parseFloat(chipStyle.paddingBottom);
      const cellBox = cell.getBoundingClientRect();
      const words = Array.from(text.data.matchAll(/\S+/g), (word) => {
        const range = document.createRange();
        range.setStart(text, word.index);
        range.setEnd(text, word.index + word[0].length);
        const rects = Array.from(range.getClientRects()).map(({ left, right, top, bottom }) => ({
          left,
          right,
          top,
          bottom,
          insideBadge:
            left >= box.left - 0.5 &&
            right <= box.right + 0.5 &&
            top >= box.top - 0.5 &&
            bottom <= box.bottom + 0.5,
        }));
        return { word: word[0], rects };
      });
      const wordTops = words.flatMap((entry) => entry.rects.map((rect) => rect.top));
      return {
        label: text.data.trim(),
        badgeClipped:
          badge.scrollWidth > badge.clientWidth + 1 || badge.scrollHeight > badge.clientHeight + 1,
        chipClipped: chip.scrollWidth > chip.clientWidth + 1,
        outsideChipContent:
          box.left < chipInnerLeft - 0.5 ||
          box.right > chipInnerRight + 0.5 ||
          box.top < chipInnerTop - 0.5 ||
          box.bottom > chipInnerBottom + 0.5,
        outsideCell: chipBox.left < cellBox.left - 0.5 || chipBox.right > cellBox.right + 0.5,
        splitWords: words.filter((entry) => entry.rects.length !== 1).map((entry) => entry.word),
        overflowWords: words
          .filter((entry) => entry.rects.some((rect) => !rect.insideBadge))
          .map((entry) => entry.word),
        singleLineFailed:
          requireSingleLine &&
          text.data.trim() === "Happening now" &&
          wordTops.some((top) => Math.abs(top - wordTops[0]!) > 1),
      };
    });
    return { pageOverflows, items };
  }, expectSingleLineLive);
}

async function assertCalendarGridBadges(page: Page, expectSingleLineLive: boolean) {
  const report = await inspectCalendarGridBadges(page, expectSingleLineLive);
  expect(report.pageOverflows).toBe(false);
  for (const item of report.items) {
    expect(item).toEqual({
      label: item.label,
      badgeClipped: false,
      chipClipped: false,
      outsideChipContent: false,
      outsideCell: false,
      splitWords: [],
      overflowWords: [],
      singleLineFailed: false,
    });
  }
}

describe(`Kit: shipped schedule navigation in Chromium`, () => {
  registerCalendarBackSearch(open);

  for (const width of [1280, 390]) {
    it(`${width}: calendar status badges keep whole words within their cells`, async () => {
      const path = "/events?view=calendar&month=2099-05";
      const response = await renderBadgeSchedule(path);
      const journey = await open(path, width, true, async () => response.clone());
      const { page } = journey;
      await assertCalendarGridBadges(page, width >= 1024);
      clean(journey);
      if (process.env.GITHUB_ACTIONS === "true") {
        const dir = "artifacts/a11y/calendar-badge-wrap";
        mkdirSync(dir, { recursive: true });
        const name = `kit-${width}x${width === 390 ? 844 : 800}`;
        const cell = page.locator('td[data-date="2099-05-05"]');
        const badges = page.locator("[data-cal-jump] .schedule-badge");
        const scrollToCell = () =>
          cell.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
        await scrollToCell();
        await page.screenshot({ path: resolve(dir, `${name}-after.png`) });
        await badges.evaluateAll((nodes) => {
          for (const badge of nodes as HTMLElement[]) {
            badge.style.overflowWrap = "inherit";
            badge.style.maxInlineSize = "none";
            badge.style.fontSize = "inherit";
            badge.style.paddingInline = ".5rem";
          }
        });
        await scrollToCell();
        await page.screenshot({ path: resolve(dir, `${name}-before.png`) });
      }
    });

    it(`${width}: CONTROL: a closed preview stays absent until a native Show turn opens it`, async () => {
      const journey = await open("/events?game=Chess&page=2", width);
      const { page } = journey;
      expect(await pastVisible(page)).toBe(false);
      expect(await page.getByRole("link", { name: hidePastName }).count()).toBe(0);
      await capture(page, `Kit-${width}-closed-control`);
      await page.getByRole("link", { name: /show past events/i }).click();
      await expect.poll(() => pastVisible(page)).toBe(true);
      expect(new URL(page.url()).searchParams.get("page")).toBe("2");
      expect(new URL(page.url()).searchParams.get("game")).toBe("Chess");
      clean(journey);
    });

    it(`${width}: keyboard Hide commits closed state and Back/Forward restores it without detached focus`, async () => {
      const journey = await open(entry, width);
      const { page } = journey;
      expect(await pastVisible(page)).toBe(true);
      await capture(page, `Kit-${width}-manual-open`);
      const hide = page.getByRole("link", { name: hidePastName });
      expect(await hide.count()).toBe(1);
      await hide.focus();
      await hide.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.has("past")).toBe(false);
      expect(await pastVisible(page)).toBe(false);
      expect(await keys(page)).toEqual(
        Array.from({ length: 20 }, (_, i) => `navigation-${i + 21}`),
      );
      expect(new URL(page.url()).searchParams.get("game")).toBe("Chess");
      expect(await page.locator('form input[name="past"]').count()).toBe(0);
      await usableFocus(page);
      await capture(page, `Kit-${width}-manual-closed`);
      await page.goBack();
      await expect.poll(() => pastVisible(page)).toBe(true);
      expect(new URL(page.url()).searchParams.get("past")).toBe("1");
      await page.goForward();
      await expect.poll(() => pastVisible(page)).toBe(false);
      expect(await page.evaluate("window.__navigationDocument")).toBe(true);
      clean(journey);
    });

    it(`${width}: first/last keyboard turns preserve scope and do not reload the document`, async () => {
      const journey = await open("/events?q=Navigation&game=Chess&past=1&page=2", width);
      const { page } = journey;
      await capture(page, `Kit-${width}-search-middle`);
      const last = page.getByRole("link", { name: lastPageName });
      expect(await last.count()).toBe(1);
      await last.focus();
      await last.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.get("page")).toBe("3");
      expect(await keys(page)).toEqual([
        "navigation-41",
        "navigation-42",
        "navigation-43",
        "navigation-44",
        "navigation-45",
      ]);
      expect(await page.getByRole("link", { name: lastPageName }).count()).toBe(0);
      await usableFocus(page);
      const first = page.getByRole("link", { name: firstPageName });
      expect(await first.count()).toBe(1);
      await first.focus();
      await first.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.has("page")).toBe(false);
      expect((await keys(page))[0]).toBe("navigation-1");
      expect(await page.getByRole("link", { name: firstPageName }).count()).toBe(0);
      expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
        q: "Navigation",
        game: "Chess",
        past: "1",
      });
      await page.goBack();
      await expect.poll(async () => (await keys(page))[0]).toBe("navigation-41");
      expect(new URL(page.url()).searchParams.get("page")).toBe("3");
      await page.goForward();
      await expect.poll(async () => (await keys(page))[0]).toBe("navigation-1");
      expect(new URL(page.url()).searchParams.has("page")).toBe(false);
      expect(await page.evaluate("window.__navigationDocument")).toBe(true);
      clean(journey);
    });

    it(`${width}: far out-of-range recovery reaches page one directly`, async () => {
      const journey = await open("/events?game=Chess&past=1&page=999", width);
      const { page } = journey;
      expect(await keys(page)).toEqual([]);
      await capture(page, `Kit-${width}-out-of-range`);
      expect(await page.getByTestId("events-out-of-range").textContent()).toContain("Page 999");
      const first = page.getByRole("link", { name: firstPageName });
      expect(await first.count()).toBe(1);
      await first.focus();
      await first.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.has("page")).toBe(false);
      expect((await keys(page))[0]).toBe("navigation-1");
      expect(await page.getByTestId("events-out-of-range").count()).toBe(0);
      await usableFocus(page);
      expect(journey.requests.filter((r) => r.fragment)).toHaveLength(1);
      clean(journey);
    });
  }

  it.each([
    ["14px font", ".events-page [data-cal-jump] .schedule-badge { font-size: 14px }"],
    [
      "40px mobile cap",
      "@media (max-width: 780px) { .events-page [data-cal-jump] .schedule-badge { max-width: 40px } }",
    ],
    [
      "30px mobile cap",
      "@media (max-width: 780px) { .events-page [data-cal-jump] .schedule-badge { max-width: 30px } }",
    ],
    [
      "two-value overflow",
      ".events-page [data-cal-jump] .schedule-badge { overflow: visible hidden; max-height: 4px }",
    ],
  ])("badge geometry rejects clipping from %s", async (_label, rule) => {
    const path = "/events?view=calendar&month=2099-05";
    const response = await renderBadgeSchedule(path);
    const journey = await open(path, 390, true, async () => response.clone(), {
      calendarCssSuffix: `\n${rule}`,
    });
    const report = await inspectCalendarGridBadges(journey.page, false);
    expect(report.pageOverflows).toBe(false);
    expect(
      report.items.every(
        ({ badgeClipped, overflowWords }) => badgeClipped || overflowWords.length > 0,
      ),
    ).toBe(true);
    clean(journey);
  });

  it.each(["ltr", "rtl"] as const)(
    "%s: calendar scroll hint stays accurate through repeated scrolling and resizing",
    async (direction) => {
      const path = "/events?view=calendar&month=2099-05";
      const response = await renderBadgeSchedule(path);
      const journey = await open(path, 390, true, async () => response.clone());
      const { page } = journey;
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const scroll = page.getByTestId("events-calendar-scroll");
      const hint = page.locator(".schedule-month-hint");
      const visibleHints = new Set<string | null>();
      for (const width of [390, 768, 800, 820, 834, 842, 843, 880, 1280, 820, 1280, 768]) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        const max = await scroll.evaluate((node) => node.scrollWidth - node.clientWidth);
        if (width <= 834) expect(max, `scroll range at ${width}px`).toBeGreaterThan(0);
        if (width >= 880) expect(max, `scroll range at ${width}px`).toBe(0);
        expect(await hint.isVisible(), `hint visibility at ${width}px`).toBe(max > 0);
        if (max === 0) continue;
        visibleHints.add(await hint.textContent());

        const end = direction === "rtl" ? -max : max;
        for (const left of [0, end, 0, end, 0]) {
          const actual = await scroll.evaluate((node, target) => {
            node.scrollTo({ left: target, behavior: "instant" });
            return node.scrollLeft;
          }, left);
          // scrollWidth and clientWidth are rounded, while scrollLeft can be fractional.
          expect(Math.abs(actual - left), `scroll endpoint at ${width}px`).toBeLessThanOrEqual(1);
          expect(await hint.isVisible()).toBe(true);
        }
      }
      expect([...visibleHints]).toEqual(["Scroll sideways to see the full calendar"]);
      clean(journey);
    },
  );

  it.each([768, 820])(
    "%i: Tab reveals Sunday's calendar status badges clear of the fade",
    async (width) => {
      const path = "/events?view=calendar&month=2099-05";
      const response = await renderBadgeSchedule(path);
      const journey = await open(path, width, false, async () => response.clone());
      const { page } = journey;
      await page.locator('td[data-date="2099-05-09"] a').focus();
      await page.keyboard.press("Tab");
      const sunday = page.locator('td[data-date="2099-05-10"] a:focus .schedule-badge');
      await expect
        .poll(() =>
          sunday.evaluate((badge) => {
            const scroll = badge.closest('[role="region"]')!;
            const fade = getComputedStyle(scroll.parentElement!, "::after");
            return (
              scroll.getBoundingClientRect().right -
              parseFloat(fade.width) -
              badge.getBoundingClientRect().right
            );
          }),
        )
        .toBeGreaterThanOrEqual(0);
      clean(journey);
    },
  );

  it.each(["minimumFontSize=14", "minimumFontSize=16", "defaultFontSize=14"])(
    "calendar status badges fit with %s",
    async (preference) => {
      const path = "/events?view=calendar&month=2099-05";
      const response = await renderBadgeSchedule(path);
      const browser = await chromium.launch({ args: [`--blink-settings=${preference}`] });
      try {
        const journey = await open(path, 390, true, async () => response.clone(), { browser });
        await assertCalendarGridBadges(journey.page, false);
        clean(journey);
      } finally {
        await browser.close();
      }
    },
  );

  it("calendar status badges stay whole at 320 to 768px and avoid clipping at wider sizes", async () => {
    const calendarPath = "/events?view=calendar&month=2099-05";
    const calendarResponse = await renderBadgeSchedule(calendarPath);
    for (const width of [320, 360, 430, 768, 820, 1024, 1440]) {
      const journey = await open(calendarPath, width, true, async () => calendarResponse.clone());
      await assertCalendarGridBadges(journey.page, width >= 1024);
      clean(journey);
      await context?.close();
      context = undefined;
    }
    for (const width of [320, 768, 1280]) {
      const journey = await open(calendarPath, width, true, async () => calendarResponse.clone(), {
        blockFonts: true,
      });
      await assertCalendarGridBadges(journey.page, width >= 1024);
      clean(journey);
      await context?.close();
      context = undefined;
    }
    const listFixture = gameRecoveryFixture({
      upcomingRows: [
        {
          ...gameRow(1, "Chess"),
          title: "SupercalifragilisticexpialidociousTournamentNight",
          startsAt: new Date("2099-05-05T20:00:00Z"),
          endsAt: new Date("2099-05-05T22:00:00Z"),
        },
      ],
    });
    const listPath = "/events?view=list&month=2099-05";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-05-05T21:00:00Z"));
    const listResponse = await listFixture.render(listPath).finally(() => vi.useRealTimers());
    for (const width of [320, 768, 1280, 1440]) {
      const journey = await open(listPath, width, true, async () => listResponse.clone());
      const { page } = journey;
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      const result = await page.locator('[data-testid="event-ongoing"]').evaluateAll((nodes) => {
        const pageOverflows = document.documentElement.scrollWidth > window.innerWidth;
        const items = nodes.map((node) => {
          const badge = node as HTMLElement;
          const card = badge.closest('[data-testid="event-card"]') as HTMLElement | null;
          const text = Array.from(badge.childNodes).find(
            (child): child is Text => child instanceof Text && child.data.trim() !== "",
          );
          if (!card || !text) throw new Error("Missing list live badge or card");
          const box = badge.getBoundingClientRect();
          const cardBox = card.getBoundingClientRect();
          const words = Array.from(text.data.matchAll(/\S+/g), (word) => {
            const range = document.createRange();
            range.setStart(text, word.index);
            range.setEnd(text, word.index + word[0].length);
            const rects = Array.from(range.getClientRects());
            return {
              word: word[0],
              split: rects.length !== 1,
              outsideBadge: rects.some(
                ({ left, right, top, bottom }) =>
                  left < box.left - 0.5 ||
                  right > box.right + 0.5 ||
                  top < box.top - 0.5 ||
                  bottom > box.bottom + 0.5,
              ),
            };
          });
          return {
            clipped:
              badge.scrollWidth > badge.clientWidth + 1 ||
              badge.scrollHeight > badge.clientHeight + 1,
            outsideCard: box.left < cardBox.left - 0.5 || box.right > cardBox.right + 0.5,
            splitWords: words.filter((entry) => entry.split).map((entry) => entry.word),
            overflowWords: words.filter((entry) => entry.outsideBadge).map((entry) => entry.word),
          };
        });
        return { pageOverflows, items };
      });
      expect(result).toEqual({
        pageOverflows: false,
        items: [{ clipped: false, outsideCard: false, splitWords: [], overflowWords: [] }],
      });
      clean(journey);
      await context?.close();
      context = undefined;
    }
  });

  it("CONTROL: existing next/history and search-forced preview work in this real transport", async () => {
    const journey = await open("/events?game=Chess&page=2");
    const { page } = journey;
    await page.getByTestId("events-pager-next").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("page")).toBe("3");
    expect(await keys(page)).toHaveLength(5);
    await page.goBack();
    await expect.poll(async () => (await keys(page)).length).toBe(20);
    expect(new URL(page.url()).searchParams.get("page")).toBe("2");
    await page.getByTestId("events-search").fill("Navigation");
    await page.getByTestId("events-search").press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("Navigation");
    expect(await pastVisible(page)).toBe(true);
    expect(await page.getByRole("link", { name: hidePastName }).count()).toBe(0);
    expect(await page.getByRole("link", { name: /continue search in past events/i }).count()).toBe(
      1,
    );
    clean(journey);
  });

  it("native/no-JS Hide and boundary recovery agree with enhanced URLs", async () => {
    const journey = await open(entry, 390, false);
    const { page } = journey;
    const hide = page.getByRole("link", { name: hidePastName });
    expect(await hide.count()).toBe(1);
    await hide.focus();
    await hide.press("Enter");
    await page.waitForURL((url) => !url.searchParams.has("past"));
    expect(await pastVisible(page)).toBe(false);
    const last = page.getByRole("link", { name: lastPageName });
    expect(await last.count()).toBe(1);
    await last.click();
    await page.waitForURL((url) => url.searchParams.get("page") === "3");
    expect(await keys(page)).toHaveLength(5);
    await page.getByRole("link", { name: firstPageName }).click();
    await page.waitForURL((url) => !url.searchParams.has("page"));
    expect((await keys(page))[0]).toBe("navigation-1");
    expect(journey.requests.some((r) => r.fragment)).toBe(false);
    clean(journey, 4);
  });

  it("native/no-JS: an unavailable search page recovers directly without discarding its scope", async () => {
    const journey = await open("/events?q=Navigation&game=Chess&past=1&page=999", 390, false);
    const { page } = journey;
    const first = page.getByRole("link", { name: firstPageName });
    expect(await first.count()).toBe(1);
    await first.focus();
    await first.press("Enter");
    await page.waitForURL((url) => !url.searchParams.has("page"));
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
      q: "Navigation",
      game: "Chess",
      past: "1",
    });
    expect((await keys(page))[0]).toBe("navigation-1");
    expect(await pastVisible(page)).toBe(true);
    clean(journey, 2);
  });

  it("CONTROL: a refused existing Next turn retains the committed screen and supports explicit retry", async () => {
    const journey = await open();
    const { page } = journey;
    const before = await snapshot(page);
    journey.failNext();
    await page.getByTestId("events-pager-next").click();
    await expect.poll(() => page.getByTestId("events-read-retry").isVisible()).toBe(true);
    expect(await snapshot(page)).toEqual(before);
    await page.getByTestId("events-read-retry").click();
    await expect.poll(async () => (await keys(page)).length).toBe(5);
    expect(new URL(page.url()).searchParams.get("page")).toBe("3");
    clean(journey);
  });

  for (const action of ["hide", "last", "recover"] as const) {
    it(`${action}: a failed turn retains committed content/URL/history and retries the same destination`, async () => {
      const journey = await open(
        action === "recover" ? "/events?game=Chess&past=1&page=999" : entry,
      );
      const { page } = journey;
      const before = await snapshot(page);
      const name =
        action === "hide" ? hidePastName : action === "last" ? lastPageName : firstPageName;
      const link = page.getByRole("link", { name });
      expect(await link.count()).toBe(1);
      const destination = await link.getAttribute("href");
      journey.failNext();
      await link.focus();
      await link.press("Enter");
      await expect.poll(() => page.getByTestId("events-read-retry").isVisible()).toBe(true);
      expect(await snapshot(page)).toEqual(before);
      await usableFocus(page);
      await page.getByTestId("events-read-retry").click();
      await expect.poll(() => page.url()).toBe(new URL(destination!, GAME_ORIGIN).href);
      const turns = journey.requests.filter((r) => r.fragment);
      expect(turns).toHaveLength(2);
      expect(turns[0]!.path).toBe(turns[1]!.path);
      clean(journey);
    });
  }

  it("a superseded Hide body cannot close the newer committed search preview", async () => {
    const journey = await open();
    const { page } = journey;
    const hide = page.getByRole("link", { name: hidePastName });
    expect(await hide.count()).toBe(1);
    await page.evaluate(`(() => {
        const original = window.fetch.bind(window); let held = false;
        window.fetch = async (url, init) => {
          const target = new URL(typeof url === 'string' ? url : url.url, location.href);
          const delay = !held && !target.searchParams.has('past');
          if (delay) held = true;
          const response = await original(url, delay ? { ...init, signal: undefined } : init);
          if (delay) { const bytes = new Uint8Array(await response.arrayBuffer()); Object.defineProperty(response, 'body', { value: new ReadableStream({ start: c => {
            c.enqueue(bytes);
            window.__navigationHeld = true; window.__releaseNavigation = () => { c.close(); window.__navigationReleased = true; };
          } }) }); }
          return response;
        };
      })()`);
    await hide.click();
    await page.waitForFunction("window.__navigationHeld === true");
    await page.getByTestId("events-search").fill("Navigation");
    await page.getByTestId("events-search").press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("Navigation");
    const committed = await snapshot(page);
    await page.evaluate("window.__releaseNavigation()");
    await page.waitForFunction("window.__navigationReleased === true");
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    expect(await snapshot(page)).toEqual(committed);
    expect(await pastVisible(page)).toBe(true);
    expect(await page.getByRole("link", { name: hidePastName }).count()).toBe(0);
    clean(journey);
  });
});
