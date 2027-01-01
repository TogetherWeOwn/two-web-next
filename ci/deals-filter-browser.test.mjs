import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { chromium, expect } from "@playwright/test";

const ORIGIN = "http://127.0.0.1:8787";
const LONG = "/deals?price=";
const SHORT = "/deals?price=free";

function html(path, shortHeight) {
  const title = path === LONG ? "All deals" : "Free deals";
  const height = path === LONG ? 5000 : shortHeight;
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
    <style>nav { position: sticky; top: 0; background: white; }</style>
    <main id="main">
      <nav><a href="${LONG}">All</a> <a href="${SHORT}">Free</a> <a href="/about">About</a></nav>
      <h1>${title}</h1>
      <ul class="deals-grid" style="min-height: ${height}px"><li>Synthetic deal</li></ul>
    </main>
    <script data-fresh="0">${script}</script>`;
}

let script;
let browser;

async function open(t, width, shortHeight = 1800) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    serviceWorkers: "block",
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const responses = [];
  const paths = [];
  let documents = 0;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname + url.search;
    if (url.origin !== ORIGIN) return route.abort();
    if (path === "/about") {
      return route.fulfill({ contentType: "text/html", body: "<h1>About fixture</h1>" });
    }
    if (path !== LONG && path !== SHORT) return route.fulfill({ status: 404 });
    if (route.request().isNavigationRequest()) documents++;
    else {
      paths.push(path);
      const respond = responses.shift();
      if (respond && !(await respond())) return route.abort("failed");
    }
    return route.fulfill({ contentType: "text/html", body: html(path, shortHeight) });
  });
  return { page, responses, paths, documents: () => documents };
}

const heading = (page) => page.getByRole("heading", { level: 1 });
const retry = (page) => page.getByRole("link", { name: "Try again" });
const offset = (page) => page.evaluate(() => window.scrollY);

async function scroll(page, y) {
  await page.evaluate((top) => window.scrollTo(0, top), y);
  await expect.poll(() => offset(page)).toBe(y);
}

describe("deals filter history in Chromium", {
  skip: process.env.DEALS_FILTER_BROWSER_TESTS !== "true",
}, () => {
  before(async () => {
    script = await readFile(new URL("../public/islands/deals-filter.js", import.meta.url), "utf8");
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
  });

  for (const width of [390, 1280]) {
    for (const direction of ["Back", "Forward"]) {
      it(`restores the offset after a failed ${direction} and two retries at ${width}px`, async (t) => {
        const { page, responses, paths, documents } = await open(t, width);
        const back = direction === "Back";
        await page.goto(ORIGIN + (back ? LONG : SHORT));
        if (!back) {
          await scroll(page, 300);
          await page.getByRole("link", { name: "All", exact: true }).click();
          await expect(heading(page)).toHaveText("All deals");
        }

        await scroll(page, 2500);
        if (back) {
          await page.getByRole("link", { name: "Free", exact: true }).click();
          await expect(heading(page)).toHaveText("Free deals");
          await scroll(page, 300);
        } else {
          await page.goBack();
          await expect(heading(page)).toHaveText("Free deals");
        }

        const release = Promise.withResolvers();
        responses.push(
          () => false,
          () => false,
          () => release.promise,
        );
        const firstRead = paths.length;
        await (back ? page.goBack() : page.goForward());
        await expect(retry(page)).toBeVisible();
        assert.equal(await page.evaluate(() => history.state), 2500);
        await retry(page).click();
        await expect(retry(page)).toBeVisible();

        await retry(page).click();
        try {
          await expect(page.locator("main")).toHaveAttribute("aria-busy", "true");
          await expect(heading(page)).toHaveText("Free deals");
        } finally {
          release.resolve(true);
        }
        await expect(heading(page)).toHaveText("All deals");
        await expect.poll(() => offset(page)).toBe(2500);
        await expect(heading(page)).toBeFocused();
        assert.equal(await page.evaluate(() => history.state), null);
        assert.deepEqual(paths.slice(firstRead), [LONG, LONG, LONG]);
        assert.equal(documents(), 1);
        t.diagnostic(`Recovered actual window.scrollY=${await offset(page)} after ${direction}`);

        await (back ? page.goForward() : page.goBack());
        await expect(heading(page)).toHaveText("Free deals");
        await expect.poll(() => offset(page)).toBe(300);
      });

      it(`restores 900px after a failed ${direction} between entries at the same offset at ${width}px`, async (t) => {
        const { page, responses, paths, documents } = await open(t, width);
        const back = direction === "Back";
        await page.goto(ORIGIN + (back ? LONG : SHORT));
        await scroll(page, 900);
        await page.getByRole("link", { name: back ? "Free" : "All", exact: true }).click();
        await expect(heading(page)).toHaveText(back ? "Free deals" : "All deals");
        await scroll(page, 900);
        if (!back) {
          await page.goBack();
          await expect(heading(page)).toHaveText("Free deals");
          await expect.poll(() => offset(page)).toBe(900);
        }

        responses.push(() => false);
        const firstRead = paths.length;
        await (back ? page.goBack() : page.goForward());
        await expect(retry(page)).toBeVisible();
        await retry(page).click();
        await expect(heading(page)).toHaveText("All deals");
        assert.equal(await offset(page), 900);
        await expect(heading(page)).toBeFocused();
        assert.equal(await page.evaluate(() => history.state), null);
        assert.deepEqual(paths.slice(firstRead), [LONG, LONG]);
        assert.equal(documents(), 1);
      });
    }
  }

  for (const target of [900, 2500]) {
    for (const direction of ["Back", "Forward"]) {
      it(`restores ${target}px after wheel scrolling during a delayed, failed ${direction}`, async (t) => {
        const { page, responses, paths, documents } = await open(t, 1280, 3500);
        const back = direction === "Back";
        await page.goto(ORIGIN + (back ? LONG : SHORT));
        await scroll(page, target);
        await page.getByRole("link", { name: back ? "Free" : "All", exact: true }).click();
        await expect(heading(page)).toHaveText(back ? "Free deals" : "All deals");
        await scroll(page, target);
        if (!back) {
          await page.goBack();
          await expect(heading(page)).toHaveText("Free deals");
          await expect.poll(() => offset(page)).toBe(target);
        }

        const release = Promise.withResolvers();
        responses.push(() => release.promise);
        const firstRead = paths.length;
        try {
          await (back ? page.goBack() : page.goForward());
          const main = page.locator("main");
          await expect(main).toHaveAttribute("aria-busy", "true");
          // Wait for the history restoration frame before scrolling the outgoing list.
          await expect.poll(() => main.evaluate((element) => element.style.minHeight)).toBe("");
          assert.equal(await offset(page), target);
          await page.mouse.move(320, 400);
          await page.mouse.wheel(0, 400 - target);
          await expect.poll(() => offset(page)).toBe(400);
          await expect(heading(page)).toHaveText("Free deals");
        } finally {
          release.resolve(false);
        }

        await retry(page).click();
        await expect(heading(page)).toHaveText("All deals");
        assert.equal(await offset(page), target);
        assert.equal(await page.evaluate(() => history.state), null);
        assert.deepEqual(paths.slice(firstRead), [LONG, LONG]);
        assert.equal(documents(), 1);
      });
    }
  }

  it("starts at the top after retrying a filter click and leaves other navigation to the browser", async (t) => {
    const { page, responses, documents } = await open(t, 1280);
    await page.goto(ORIGIN + LONG);
    await scroll(page, 2500);
    responses.push(() => false);
    await page.getByRole("link", { name: "Free", exact: true }).click();
    await expect(retry(page)).toBeVisible();
    await retry(page).click();
    await expect(heading(page)).toHaveText("Free deals");
    assert.equal(await offset(page), 0);
    assert.equal(documents(), 1);
    await page.getByRole("link", { name: "About" }).click();
    await expect(heading(page)).toHaveText("About fixture");
    assert.equal(page.url(), ORIGIN + "/about");
  });
});
