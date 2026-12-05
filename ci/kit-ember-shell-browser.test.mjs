import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { withKitOfflineBrowser } from "./kit-offline-browser.mjs";

const mobile = { width: 390, height: 844 };
const member = "?state=member&auth=1";
const menu = (page, role = "button") => page.getByRole(role, { name: "Menu", exact: true });
const shot = (page, name) =>
  page.screenshot({ path: `artifacts/kit-ember-shell/${name}.png`, animations: "disabled" });
const route = new URL("../test/fixtures/kit-ember-shell-route.svelte", import.meta.url);
const source = await readFile(route, "utf8");

const desktop = { width: 1280, height: 800 };
const headerCss = "/kit-site-header.css";

test("Ember deal cards retain visible keyboard focus and AA contrast on hub and store views", {
  timeout: 240_000,
}, async () => {
  const direct = {
    name: "View on Steam for Signal Ridge",
    href: "https://store.steampowered.com/app/1",
    rel: "noopener",
    price: "USD 0.00",
  };
  const sponsored = {
    name: "View on Humble Bundle for Harbor Atlas",
    href: "/deals?out=0ed54391-822e-48da-a8e3-d848695e9907&source=",
    rel: "sponsored nofollow noreferrer noopener",
    price: "USD 19.99",
  };
  const views = [
    { source: "hub", search: "", offers: [direct, sponsored] },
    { source: "store", search: "?store=steam", offers: [direct] },
    { source: "store", search: "?store=humble", offers: [sponsored] },
  ];
  await withKitOfflineBrowser(
    {
      page: `<script lang="ts">
      import DealsFixture from "../../../../test/fixtures/kit-deals-route.svelte";
      let { data } = $props();
    </script><DealsFixture {data} />`,
      pageServer: 'export const load = ({ url }) => ({ store: url.searchParams.get("store") });',
      searches: views.map(({ search }) => search),
    },
    async ({ page, open }) => {
      for (const viewport of [desktop, mobile]) {
        await page.setViewportSize(viewport);
        for (const { source, search, offers } of views) {
          await open(search);
          const disclosure = page.getByText("Some links on this page are affiliate links.", {
            exact: false,
          });
          await expect(disclosure).toHaveCount(Number(offers.includes(sponsored)));
          if (offers.includes(sponsored)) {
            await expect(disclosure.getByRole("link")).toHaveAttribute("href", "/terms");
          }
          for (const offer of offers) {
            const link = page.getByRole("link", { name: offer.name, exact: true });
            const card = page.getByRole("article").filter({ has: link });
            const href = offer === sponsored ? offer.href + source : offer.href;
            await expect(link).toHaveAttribute("href", href);
            await expect(link).toHaveAttribute("rel", offer.rel);
            await expect(card.locator(".price")).toHaveText(offer.price);
            await expect(card.locator("time")).toHaveAttribute(
              "datetime",
              "2026-10-20T12:00:00.000Z",
            );
            await expect(
              card.getByText("Verify the current price at the store.", { exact: false }),
            ).toBeVisible();
            await card.getByRole("heading").getByRole("link").focus();
            await page.keyboard.press("Tab");
            await expect(link).toBeFocused();
            await expect(link).toHaveCSS("outline-style", "solid");
            await expect(link).toHaveCSS("outline-width", "2px");
            await expect(link).toHaveCSS("outline-offset", "3px");
            assert.ok((await link.boundingBox()).height >= 44);
            const ratios = await link.evaluate((element) => {
              const contrast = (a, b) => {
                const luminance = (color) =>
                  color
                    .match(/\d+/g)
                    .map(Number)
                    .map((channel) => channel / 255)
                    .map((channel) =>
                      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
                    )
                    .reduce(
                      (sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index],
                      0,
                    );
                const values = [luminance(a), luminance(b)];
                return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
              };
              const card = element.closest("article");
              const panel = getComputedStyle(card).backgroundColor;
              const action = getComputedStyle(element);
              const price = getComputedStyle(card.querySelector(".price")).color;
              const checked = getComputedStyle(card.querySelector("time")).color;
              const disclosure = document.querySelector(".affiliate-disclosure");
              const text = [
                contrast(price, panel),
                contrast(checked, panel),
                contrast(action.color, action.backgroundColor),
              ];
              if (disclosure) {
                const style = getComputedStyle(disclosure);
                text.push(contrast(style.color, style.backgroundColor));
                text.push(
                  contrast(
                    getComputedStyle(disclosure.querySelector("a")).color,
                    style.backgroundColor,
                  ),
                );
              }
              return {
                text,
                fill: contrast(action.backgroundColor, panel),
                focus: contrast(action.outlineColor, panel),
              };
            });
            assert.ok(
              ratios.text.every((ratio) => ratio >= 4.5),
              JSON.stringify(ratios),
            );
            assert.ok(ratios.fill >= 3 && ratios.focus >= 3, JSON.stringify(ratios));
            const kind = offer === direct ? "direct" : "sponsored";
            await shot(page, `deals-${search.slice(7) || "hub"}-${kind}-${viewport.width}`);
          }
        }
      }
    },
  );
});

async function assertLockup(page, narrow, desktopHeight = 50) {
  const logo = page.locator("[data-kit-site-header] .brand img:visible");
  await expect(logo).toHaveCount(1);
  await expect(logo).toHaveAttribute("src", "/logo.svg");
  await expect(logo).toHaveCSS("height", narrow ? "32px" : `${desktopHeight}px`);
  const { width, loaded } = await logo.evaluate((img) => ({
    width: img.getBoundingClientRect().width,
    loaded: img.complete && img.naturalWidth > 0,
  }));
  assert.ok(loaded, "full lockup image loaded");
  if (narrow) assert.ok(width > 114 && width < 117, `full mobile lockup width: ${width}px`);
  else if (desktopHeight === 50) assert.equal(width, 180);
  else assert.ok(Math.abs(width - (desktopHeight * 180) / 50) < 1, `full lockup width: ${width}px`);
}

async function checkStandaloneHeader(page, html) {
  // Closing the fallback menu leaves #kit-menu in the URL; use a distinct
  // query so this navigation cannot reuse the document via its fragment.
  const standaloneUrl = new URL("?standalone-header=1", page.url()).href;
  const assets = ["/styles.css", "/theme-tokens.css", headerCss, "/theme.css"];
  // Keep the built SSR markup, with only public stylesheets and the legacy
  // theme last. Neither the root bundle nor source order can hide a cascade tie.
  const standalone = html.replace(
    /<head>[\s\S]*?<\/head>/,
    `<head><meta name="viewport" content="width=device-width, initial-scale=1">${assets
      .map((name) => `<link rel="stylesheet" href="${name}">`)
      .join("")}</head>`,
  );
  assert.notEqual(standalone, html);
  assert.doesNotMatch(standalone, /_app\/immutable\//);
  await page.route(standaloneUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: { "content-security-policy": "style-src 'self'; script-src 'none'" },
      body: standalone,
    }),
  );
  try {
    await page.setViewportSize(desktop);
    const [css] = await Promise.all([
      page.waitForResponse(new URL(headerCss, standaloneUrl).href),
      page.goto(standaloneUrl),
    ]);
    assert.equal(css.status(), 200);
    assert.match(css.headers()["content-type"], /^text\/css\b/);
    await assertLockup(page, false);
    await shot(page, "standalone-desktop-1280");
    await page.setViewportSize(mobile);
    await assertLockup(page, true);
    await shot(page, "standalone-mobile-390");
    await menu(page, "link").click();
    await expect(page.getByRole("link", { name: "Close menu" })).toBeVisible();
    await assertLockup(page, true);
    await shot(page, "standalone-mobile-open-390");
  } finally {
    await page.unroute(standaloneUrl);
  }
}

test("built Ember shell preserves its landmarks and account states without JavaScript", {
  timeout: 720_000,
}, async () => {
  await mkdir("artifacts/kit-ember-shell", { recursive: true });
  for (const state of ["guest", "member", "hidden"]) {
    const search = state === "member" ? member : `?state=${state}`;
    await withKitOfflineBrowser(
      { page: source, search, searches: ["?legacy=1"] },
      async ({ page, html, open }) => {
        assert.match(html, /_app\/immutable\/assets\/[^" ]+\.css/);
        assert.equal(await page.locator('a[href="#main"]').count(), 1);
        assert.equal(
          await page
            .locator("[data-kit-site-header]")
            .evaluate((header) => getComputedStyle(header).display),
          "grid",
        );
        assert.equal(await page.getByRole("main").count(), 1);
        assert.equal(await page.getByRole("contentinfo").count(), 1);
        assert.equal(
          await page.getByRole("navigation", { name: "Account" }).count(),
          state === "hidden" ? 0 : 1,
        );
        assert.equal(
          await page.getByRole("link", { name: "Your profile" }).count(),
          state === "member" ? 1 : 0,
        );
        assert.equal(
          await page.getByRole("link", { name: "Sign in with Discord" }).count(),
          state === "guest" ? 1 : 0,
        );
        assert.equal(
          await page.getByRole("link", { name: "Ladder" }).count(),
          state === "member" ? 1 : 0,
        );
        for (const viewport of [desktop, mobile]) {
          await page.setViewportSize(viewport);
          const header = page.getByRole("banner");
          const compact = viewport === mobile;
          await assertLockup(page, compact, 38);
          await expect(header).toHaveCSS("min-height", compact ? "60px" : "68px");
          await expect(header).toHaveCSS("position", "sticky");
          const join = header.getByRole("link", { name: "Join", exact: true });
          await expect(join).toHaveCount(Number(state === "guest"));
          await expect(header.getByText(/online/i)).toHaveCount(0);
          if (!compact) {
            const primary = header.getByRole("navigation", { name: "Primary" });
            await expect(primary.getByRole("link")).toHaveText(
              state === "member" ? ["Events", "Ladder", "About"] : ["Events", "About"],
            );
          }
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          assert.equal(
            await page
              .getByRole("navigation", { name: "Footer" })
              .evaluate((nav) => getComputedStyle(nav).marginTop),
            "0px",
          );
          const edges = await page.evaluate(() => {
            const main = document.querySelector("main");
            const footerContent = document.querySelector(".footer-content");
            const brand = document.querySelector(".menu-brand");
            return [
              main.getBoundingClientRect().left + parseFloat(getComputedStyle(main).paddingLeft),
              footerContent.getBoundingClientRect().left,
              brand.getBoundingClientRect().left,
            ];
          });
          assert.deepEqual(edges, compact ? [20, 20, 20] : [60, 60, 60]);
          await page.screenshot({
            path: `artifacts/kit-ember-shell/${state}-${viewport.width}.png`,
            fullPage: true,
          });
          if (state === "guest") {
            await page.keyboard.press("Tab");
            assert.equal(
              await page
                .locator('a[href="#main"]')
                .evaluate((link) => link === document.activeElement),
              true,
            );
            await page.screenshot({
              path: `artifacts/kit-ember-shell/skip-focused-${viewport.width}.png`,
              fullPage: true,
            });
            await page.reload();
          }
          const fallback = menu(page, "link");
          const sheet = page.locator(".menu-sheet");
          if (viewport.width === 390) {
            await expect(sheet).toBeHidden();
            assert.equal(await fallback.getAttribute("aria-expanded"), null);
            await fallback.click();
            const account = sheet.getByRole("navigation", { name: "Account" });
            const link = (name) => sheet.getByRole("link", { name });
            await expect(account).toHaveCount(Number(state !== "hidden"));
            await expect(link("Profile")).toHaveCount(Number(state === "member"));
            await expect(link("Sign in with Discord")).toHaveCount(Number(state === "guest"));
            await expect(join.and(sheet.locator("a"))).toHaveCount(Number(state === "guest"));
            await expect(link("Ladder")).toHaveCount(Number(state === "member"));
            await expect(page.locator("[inert]")).toHaveCount(0);
            if (state !== "hidden") await expect(account).toHaveCSS("justify-self", "stretch");
            await shot(page, `nojs-${state}-open-390`);
            const close = link("Close menu");
            const about = page
              .getByRole("navigation", { name: "Footer" })
              .getByRole("link", { name: "About", exact: true });
            await close.focus();
            for (const target of [about, close, about]) {
              await page.keyboard.press(target === close ? "Shift+Tab" : "Tab");
              await expect(target).toBeFocused();
            }
            await expect(sheet.locator("..")).toHaveCSS("position", "static");
          }
          if (state === "member") {
            const button = page.getByTestId(viewport.width === 390 ? "menu-signout" : "signout");
            const location = page.url();
            const logout = new URL("/logout", location).href;
            await page.route(logout, (route) => route.fulfill({ body: "OK" }), { times: 1 });
            const [post] = await Promise.all([page.waitForRequest(logout), button.click()]);
            assert.equal(post.method(), "POST");
            await page.goto(location);
          }
          if (viewport.width === 390) {
            await sheet.getByRole("link", { name: "Close menu" }).click();
            await expect(sheet).toBeHidden();
          }
        }
        if (state === "guest") await checkStandaloneHeader(page, await open("?legacy=1"));
      },
    );
  }
});

test("CSR-disabled Kit header supports keyboard, account variants, and a blocked island", {
  timeout: 720_000,
}, async () => {
  const states = [
    ["guest", "?state=guest", 0, "page"],
    ["member", member, 1, "location"],
    ["nonmember", "?auth=1", 1, "page"],
    ["unknown", "?state=member", 0, "location"],
    ["hidden", "?state=hidden&auth=1", 0, "page"],
  ];
  const searches = states.map(([, search]) => search);
  const options = { page: source, javaScriptEnabled: true, headerMenu: true, searches };
  await withKitOfflineBrowser(options, async ({ page, html, open }) => {
    const url = page.url();
    const toggle = menu(page);
    const sheet = page.locator(".menu-sheet");
    const row = (name, role = "link") => sheet.getByRole(role, { name, exact: true });
    const home = row("Home");
    const inert = page.locator("main[inert], footer[inert]");
    assert.match(html, /<script src="\/islands\/site-header-menu\.js" defer>/);
    assert.doesNotMatch(html, /_app\/immutable\/(entry|nodes)/);
    await page.setViewportSize(mobile);
    await toggle.focus();
    await shot(page, "enhanced-closed-390");
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      assert.equal(await sheet.locator(":focus").count(), 0);
    }
    await toggle.click();
    await expect(home).toBeFocused();
    await expect(inert).toHaveCount(2);
    await expect(sheet.getByText("Close menu")).toBeHidden();
    await shot(page, "keyboard-open-390");
    await expect(row("Sign in with Discord")).toHaveCSS("justify-content", "flex-start");
    for (const [i, target] of [toggle, row("Join"), toggle, home].entries()) {
      await page.keyboard.press(i < 2 ? "Shift+Tab" : "Tab");
      await expect(target).toBeFocused();
    }
    const axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]);
    assert.deepEqual((await axe.analyze()).violations, []);
    for (const close of [() => page.keyboard.press("Escape"), () => toggle.press("Enter")]) {
      await close();
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(inert).toHaveCount(0);
      await toggle.press("Space");
    }
    await home.evaluate((el) => el.addEventListener("click", (event) => event.preventDefault()));
    await home.click();
    await expect(sheet).toBeHidden();
    await expect(toggle).not.toBeFocused();
    for (const start of [home, toggle]) {
      await page.setViewportSize({ ...mobile, width: 820 });
      await page.goto(`${url}${member}#menu-sheet`);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      if (start === toggle) await page.keyboard.press("Shift+Tab");
      await expect(start).toBeFocused();
      await page.setViewportSize({ ...mobile, width: 821 });
      await expect(inert).toHaveCount(0);
      await expect(row("Events")).toBeFocused();
    }
    await page.setViewportSize({ ...mobile, width: 320 });
    await expect(toggle).toBeFocused();
    await toggle.click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot(page, "enhanced-open-320");
    await page.setViewportSize(mobile);
    for (const [name, search, count, current] of states) {
      await open(search);
      await toggle.click();
      await expect(row("Profile")).toHaveCount(Number(name === "member"));
      await expect(row("Sign out", "button")).toHaveCount(count);
      await expect(sheet.locator("[aria-current]")).toHaveAttribute("aria-current", current);
      await expect(row("Ladder")).toHaveCount(Number(current === "location"));
      await expect(row("Account", "navigation")).toHaveCount(Number(name !== "hidden"));
      await shot(page, `${name}-menu-open-390`);
    }
    const header = page.getByRole("banner");
    const canvas = await header.evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    const brand = header.getByRole("link", { name: "Together We Own homepage" });
    await expect(brand).toHaveCSS("forced-color-adjust", "auto");
    await expect(brand.locator("img")).toHaveCSS("background-color", canvas);
    await toggle.press("Space");
    await toggle.press("Space");
    await expect(home).toHaveCSS("outline-style", "solid");
    await expect(sheet).toHaveCSS("animation-name", "none");
    await shot(page, "forced-colors-open-390");

    // Playwright viewport widths are integers; pin the exact CSS complement too.
    const css = await readFile(new URL("../web/src/lib/ember-header.css", import.meta.url), "utf8");
    assert.match(css, /@media not all and \(max-width: 820px\)/);
    await open("?state=guest");
    const join = header.getByRole("link", { name: "Join", exact: true });
    for (const width of [820, 821]) {
      await page.setViewportSize({ ...mobile, width });
      await expect(join).toHaveCount(1);
      await expect(menu(page)).toHaveCount(Number(width === 820));
    }
    await page.setViewportSize(mobile);
    await brand.focus();
    await page.keyboard.press("Tab");
    await expect(join).toBeFocused();
    await expect(join).toHaveCSS("outline-style", "solid");
    await shot(page, "forced-colors-guest-390");

    const island = new URL("/islands/site-header-menu.js", url).href;
    await page.route(island, (route) => route.abort());
    async function assertFallback(name) {
      const trigger = menu(page, "link");
      assert.equal(await trigger.getAttribute("aria-expanded"), null);
      await trigger.click();
      await expect(page).toHaveURL(/#menu-sheet$/);
      await expect(row("Close menu")).toBeVisible();
      await expect(inert).toHaveCount(0);
      await shot(page, `${name}-open-390`);
    }
    await open("?state=guest");
    await assertFallback("blocked-island");
    await page.unroute(island);
    await page.addInitScript(() => Reflect.deleteProperty(HTMLElement.prototype, "inert"));
    const [response] = await Promise.all([page.waitForResponse(island), open("?state=guest")]);
    assert.equal(response.ok(), true);
    assert.equal(await page.evaluate(() => "inert" in HTMLElement.prototype), false);
    await assertFallback("no-inert");

    // Home uses the same marker on its own header, without the fragment target.
    const markedHeader = page.locator("header[data-kit-site-header]");
    await markedHeader.evaluate((header) => {
      header.removeAttribute("id");
      header.removeAttribute("class");
    });
    await expect(markedHeader).toHaveCSS("position", "sticky");
    await expect(markedHeader).toHaveCSS("padding-inline-start", "0px");
    await expect(markedHeader).toHaveCSS("z-index", "1");
  });
});
