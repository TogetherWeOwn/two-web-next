import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";
import { textContrast } from "../../ci/a11y-interactions.mjs";
import { HONO_ORIGIN, KIT_ORIGIN, PARITY_VIEWPORTS } from "../kit-parity";
import { withKitOfflineBrowser } from "../../ci/kit-offline-browser.mjs";

// Real-app viewport evidence, not visual-regression baseline acceptance.
// CI runs this read-only capture before journeys mutate the disposable seed.
const targets = [
  { name: "hono", origin: HONO_ORIGIN, path: "/" },
  { name: "kit", origin: KIT_ORIGIN, path: "/events/past" },
  { name: "kit-home", origin: KIT_ORIGIN, path: "/", cta: ".hero-action .btn" },
  {
    name: "kit-events",
    origin: KIT_ORIGIN,
    path: "/events",
    cta: ".schedule-heading .btn",
    shell: ".base-theme:has(> .ember-header)",
  },
  { name: "kit-join", origin: KIT_ORIGIN, path: "/join", cta: ".join-primary" },
  {
    name: "kit-about",
    origin: KIT_ORIGIN,
    path: "/about",
    cta: "[data-testid=about-join]",
    shell: ".base-theme:has(> [data-kit-site-header])",
  },
] as const;
const states = ["default", "reduced-motion", "forced-colors", "keyboard-focus"] as const;
const charcoal = "rgb(21, 16, 15)";
const amber = "linear-gradient(135deg, rgb(255, 170, 71), rgb(255, 156, 54))";
const ember = "rgb(255, 156, 54)";
const onAccent = "rgb(29, 11, 0)";

test("games and member profile consume the shared Ember palette and control states", async ({}, testInfo) => {
  test.setTimeout(180_000);
  // Both route components are exercised with synthetic records. The browse
  // rollout flag and private member reads are independent of this CSS.
  await withKitOfflineBrowser(
    {
      source: process.cwd(),
      searches: ["?games", "?member", "?owner"],
      pageServer: `export const load = ({ url }) => ({
        member: !url.searchParams.has("games"), owner: url.searchParams.has("owner"),
      });`,
      page: `<script>
        import Games from "../games/+page.svelte";
        import Profile from "#lib/ProfileView.svelte";
        import { gamesFilterForm } from "../../../../src/games/browse-form";
        let { data } = $props();
        const catalog = {
          page: 1,
          canonical: "https://example.test/games",
          sorts: [{ href: "/games", label: "Popular", value: "popular", current: true }],
          filters: gamesFilterForm({ filters: {}, params: [] }, false, "popular"),
          games: [{ slug: "fixture-night", name: "Fixture Night", genres: ["Strategy"], platforms: ["PC"], priceUsdCents: 1999 }],
        };
        const member = {
          id: "900000000000009802", username: "Ember Fixture", avatar: null,
          bio: "I host tabletop nights.", games: ["Fixture Night"], timezone: null,
        };
      </script>
      {#if data.member}
        <Profile {member} appUrl="https://example.test" isOwner={data.owner} />
      {:else}
        <Games data={catalog} />
      {/if}`,
    },
    async ({ page, open }: { page: Page; open: (search: string) => Promise<string> }) => {
      for (const route of ["games", "member"]) {
        await open(`?${route}`);
        const shell = page.locator(".base-theme");
        await expect(shell).toHaveCSS("background-color", charcoal);
        await expect(shell).toHaveCSS("background-image", /^radial-gradient\(/);
        if (route === "games") {
          await expect(
            page.getByRole("link", { name: "Fixture Night", exact: true }),
          ).toBeVisible();
          const currentSort = page.getByRole("link", { name: "Popular" });
          await expect(currentSort).toHaveCSS("text-decoration-line", "underline");
          await expect(currentSort).toHaveCSS("text-decoration-color", ember);
          await expect(currentSort).toHaveCSS("text-decoration-thickness", "2px");
          const platform = page.getByRole("checkbox", { name: "PC", exact: true });
          await expect(platform).toHaveCSS("outline-color", "rgb(168, 154, 142)");
          await expect(platform).toHaveCSS("outline-style", "solid");
          await expect(platform).toHaveCSS("outline-width", "1px");
          await expect(page.locator(".game-card")).toHaveCSS(
            "background-image",
            "linear-gradient(rgb(36, 28, 25), rgb(28, 22, 20))",
          );
        } else {
          await expect(page.getByRole("heading", { name: "Ember Fixture" })).toBeVisible();
          await expect(page.getByRole("link", { name: "Your profile" })).toHaveCSS(
            "background-image",
            amber,
          );
          await expect(page.getByRole("link", { name: "Events", exact: true })).toHaveCSS(
            "background-image",
            "none",
          );
        }
        for (const { size } of PARITY_VIEWPORTS) {
          await page.setViewportSize(size);
          await page.screenshot({ path: testInfo.outputPath(`ember-${route}-${size.width}.png`) });
        }
      }
      await open("?owner");
      const privacy = page.getByRole("checkbox", { name: "Hide me from the member leaderboard" });
      await expect(privacy).toHaveCSS("border-top-color", "rgb(168, 154, 142)");
      await expect(privacy).toHaveCSS("border-top-style", "solid");
      await expect(privacy).toHaveCSS("border-top-width", "1px");
      await expect(privacy).toHaveCSS("background-color", "rgb(46, 36, 32)");
      await privacy.focus();
      await expect(privacy).toBeFocused();
      await expect(privacy).toHaveCSS("outline-color", ember);
      await expect(privacy).toHaveCSS("outline-style", "solid");
      await expect(privacy).toHaveCSS("outline-width", "2px");
      await expect(privacy).toHaveCSS("outline-offset", "3px");
      await page.keyboard.press("Space");
      await expect(privacy).toBeChecked();
      await expect(privacy).toHaveCSS("background-color", ember);
      await expect(privacy).toHaveCSS("color", onAccent);
      for (const { size } of PARITY_VIEWPORTS) {
        await page.setViewportSize(size);
        await privacy.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: testInfo.outputPath(`ember-profile-switch-${size.width}.png`),
        });
      }
    },
  );
});

test("Kit recovery uses Ember actions with visible keyboard focus and no scripts", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const retryUrl = "/auth/discord?next=%2Fprofile%3Fedit%3D1";
  const inviteUrl = "/discord";
  const reference = "0123456789abcdef";
  const withReference = "?reference=fixture";
  const amber = "rgb(255, 156, 54)";
  // Ground 4 is lighter than the Kit canvas and its low-opacity glow.
  const backdropBound = "rgb(62, 50, 44)";
  const model = {
    title: "Your session expired",
    message:
      "Your earlier changes were not saved. Sign in again, then review and submit them when you are ready.",
    retryUrl,
    retryLabel: "Log in with Discord",
    inviteUrl,
  };
  await withKitOfflineBrowser(
    {
      page: `<script>import Recovery from '#lib/Recovery.svelte'; let { data } = $props();</script>
<Recovery {...data} />`,
      pageServer: `export const load = ({ url }) => ({
        ...${JSON.stringify(model)},
        supportReference: url.searchParams.has('reference') ? ${JSON.stringify(reference)} : undefined,
      });`,
      searches: [withReference],
    },
    async ({ page, open }: { page: Page; open: (search: string) => Promise<string> }) => {
      // Fulfill destination documents in the browser so Enter proves a GET
      // navigation without starting OAuth or leaving the offline fixture.
      for (const destination of [retryUrl, inviteUrl]) {
        await page.route(new URL(destination, page.url()).href, async (route) => {
          expect(route.request().method()).toBe("GET");
          expect(route.request().isNavigationRequest()).toBe(true);
          await route.fulfill({ contentType: "text/plain", body: "Fixture destination" });
        });
      }

      const retry = page.getByRole("link", { name: model.retryLabel, exact: true });
      const invite = page.getByRole("link", { name: "Join with an invite link instead" });
      const support = page.getByTestId("error-support-reference");
      const tabToRetry = async () => {
        await page.keyboard.press("Tab");
        await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
        await page.keyboard.press("Enter");
        await page.keyboard.press("Tab");
      };

      for (const viewport of PARITY_VIEWPORTS) {
        await page.setViewportSize(viewport.size);
        for (const forcedColors of ["none", "active"] as const) {
          await page.emulateMedia({ forcedColors });
          for (const search of ["", withReference]) {
            await open(search);
            await expect(page.locator("script")).toHaveCount(0);
            await expect(retry).toHaveAttribute("href", retryUrl);
            await expect(invite).toHaveAttribute("href", inviteUrl);
            await expect(invite).toHaveCSS("text-decoration-line", "underline");
            await expect(invite).toHaveCSS("min-height", "44px");
            if (search) await expect(support).toHaveText(reference);
            else await expect(support).toHaveCount(0);
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
              viewport.size.width,
            );

            const name = `ember-kit-recovery-${viewport.name}-${search ? "reference" : "plain"}-${forcedColors}`;
            if (forcedColors === "none") {
              await expect(retry).toHaveCSS(
                "background-image",
                `linear-gradient(135deg, rgb(255, 170, 71), ${amber})`,
              );
              const retryInk = await retry.evaluate((link) => getComputedStyle(link).color);
              expect(textContrast(retryInk, amber)).toBeGreaterThanOrEqual(4.5);
              for (const element of [invite, ...(search ? [support] : [])]) {
                const ink = await element.evaluate((node) => getComputedStyle(node).color);
                expect(textContrast(ink, backdropBound)).toBeGreaterThanOrEqual(4.5);
              }
            } else {
              await expect(retry).toHaveCSS("background-image", "none");
              await expect(retry).toHaveCSS("border-top-style", "solid");
              const border = await retry.evaluate((link) => {
                const style = getComputedStyle(link);
                return {
                  width: style.borderTopWidth,
                  color: style.borderTopColor,
                  ink: style.color,
                };
              });
              expect(border.width).toBe("1px");
              expect(border.color).toBe(border.ink);
            }

            await tabToRetry();
            const focusColors = {} as Record<string, string>;
            for (const [action, link] of [
              ["retry", retry],
              ["invite", invite],
            ] as const) {
              await expect(link).toBeFocused();
              await expect(link).toHaveCSS("outline-style", "solid");
              await expect(link).toHaveCSS("outline-width", "2px");
              await expect(link).toHaveCSS("outline-offset", "3px");
              const outline = await link.evaluate((node) => getComputedStyle(node).outlineColor);
              if (forcedColors === "none") {
                expect(outline).toBe(amber);
                expect(textContrast(outline, backdropBound)).toBeGreaterThanOrEqual(3);
              } else {
                // The shared forced-colors focus rule must resolve to the system Highlight.
                const highlight = await page.evaluate(() => {
                  const probe = document.createElement("span");
                  probe.style.outlineColor = "Highlight";
                  document.body.appendChild(probe);
                  const color = getComputedStyle(probe).outlineColor;
                  probe.remove();
                  return color;
                });
                expect(outline).toBe(highlight);
              }
              focusColors[action] = outline;
              await page.screenshot({ path: testInfo.outputPath(`${name}-${action}.png`) });
              await page.keyboard.press("Tab");
            }
            writeFileSync(
              testInfo.outputPath(`${name}.json`),
              JSON.stringify(focusColors, null, 2),
            );
          }
        }

        // The links work with the same JavaScript-disabled document regardless of palette.
        await open("");
        for (const [link, destination] of [
          [retry, retryUrl],
          [invite, inviteUrl],
        ] as const) {
          const expected = new URL(destination, page.url()).href;
          await link.press("Enter");
          await expect(page).toHaveURL(expected);
          await expect(page.locator("body")).toHaveText("Fixture destination");
          await open("");
        }
      }
    },
  );
});

// The row has no production consumer yet. Render the actual component in a
// disposable Kit route; this capture does not claim consumer-page parity.
test("captures structured-time row states in Kit without JavaScript", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const fixture = `<script>import StructuredTime from '#lib/StructuredTime.svelte';</script>
<div class="base-theme">
<StructuredTime state="upcoming" startsAt="2026-12-01T19:00:00Z" zone="America/New_York" />
<StructuredTime state="past" startsAt="2026-12-01T19:00:00Z" endsAt="2026-12-01T20:00:00Z" zone="UTC" />
<StructuredTime state="cancelled" startsAt="2026-12-01T19:00:00Z" zone="UTC" />
<StructuredTime state="upcoming" startsAt={null} />
</div>`;
  const viewports = [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ];
  await withKitOfflineBrowser(
    { source: process.cwd(), page: fixture },
    async ({ page }: { page: any }) => {
      await expect(page.locator(".row-time")).toHaveCount(4);
      await expect(page.locator(".row-time .line1").first()).toHaveCSS(
        "color",
        "rgb(246, 241, 234)",
      );
      await expect(page.locator(".row-time .line2").first()).toHaveCSS(
        "color",
        "rgb(168, 154, 142)",
      );
      await expect(page.locator(".row-time").first()).toHaveCSS("row-gap", "4px");
      await expect(page.locator(".row-time .line1").first()).toHaveCSS("font-size", "15px");
      await expect(page.locator(".row-time .word")).toHaveCSS("font-weight", "600");
      await expect(page.locator(".row-time .word")).toHaveCSS("margin-left", "8px");
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await page.screenshot({
          path: testInfo.outputPath(`ember-structured-time-${viewport.width}.png`),
          fullPage: false,
        });
      }
    },
  );
  // Axe injects scripts, so run it in a separate JavaScript-enabled context.
  await withKitOfflineBrowser(
    { source: process.cwd(), page: fixture, javaScriptEnabled: true },
    async ({ page }: { page: any }) => {
      await expect(page.locator(".row-time")).toHaveCount(4);
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        const accessibility = await new AxeBuilder({ page }).include(".row-time").analyze();
        expect(accessibility.violations).toEqual([]);
      }
    },
  );
});

test("Kit join reflows at 320px and has no accessibility violations", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === KIT_ORIGIN
      ? route.continue()
      : route.abort("blockedbyclient"),
  );
  const response = await page.goto(`${KIT_ORIGIN}/join`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["x-two-renderer"]).toBe("kit");
  await expect(page.getByTestId("join-oneclick")).toBeVisible();
  const overflow = await page.evaluate("document.documentElement.scrollWidth > window.innerWidth");
  expect(overflow).toBe(false);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

for (const target of targets) {
  for (const viewport of PARITY_VIEWPORTS) {
    for (const state of states) {
      test.describe(`ember evidence: ${target.name} ${viewport.name} ${state}`, () => {
        test.use({
          viewport: viewport.size,
          reducedMotion: state === "reduced-motion" ? "reduce" : "no-preference",
          forcedColors: state === "forced-colors" ? "active" : "none",
        });

        test("renders the pinned UI and captures the viewport", async ({ page }, testInfo) => {
          const pageErrors: string[] = [];
          page.on("pageerror", (error) => pageErrors.push(error.message));
          await page.route("**/*", (route) => {
            const origin = new URL(route.request().url()).origin;
            return origin === HONO_ORIGIN || origin === KIT_ORIGIN
              ? route.continue()
              : route.abort("blockedbyclient");
          });
          const response = await page.goto(`${target.origin}${target.path}`);
          expect(response?.status()).toBe(200);
          const shell = page.locator("shell" in target ? target.shell : ".base-theme");
          if (target.name === "kit") {
            expect(response?.headers()["x-two-renderer"]).toBe("kit");
            await expect(page.getByTestId("past-events")).toBeVisible();
            await expect(page.getByText("E2E Past Night", { exact: true })).toBeVisible();
          } else if (target.name === "kit-join") {
            expect(response?.headers()["x-two-renderer"]).toBe("kit");
            await expect(
              page.getByRole("heading", { level: 1, name: "Play with people who show up." }),
            ).toBeVisible();
            await expect(page.getByTestId("join-oneclick")).toBeVisible();
          } else if (target.name === "kit-events") {
            await expect(page.locator("#events-heading")).toBeVisible();
            const currentView = page.locator('.segments > a[aria-current="page"]');
            await expect(currentView).toBeVisible();
            if (state === "forced-colors") {
              await expect(currentView).toHaveCSS("text-decoration-line", "underline");
              if (viewport.name === "desktop") {
                const currentNav = page.locator(".ember-header .main-nav a[aria-current]");
                await expect(currentNav).toBeVisible();
                await expect(currentNav).toHaveCSS("text-decoration-line", "underline");
              }
            } else {
              await expect(currentView).toHaveCSS("background-color", ember);
              await expect(currentView).toHaveCSS("color", onAccent);
            }
          } else if (target.name === "kit-about") {
            await expect(page.locator("#about-heading")).toBeVisible();
          } else {
            await expect(page.locator("#home-heading")).toBeVisible();
          }
          if ("cta" in target) {
            expect(response?.headers()["x-two-renderer"]).toBe("kit");
            const cta = page.locator(target.cta);
            await expect(cta).toBeVisible();
            if (state === "forced-colors") {
              await expect(shell).toHaveCSS("background-image", "none");
              await expect(cta).toHaveCSS("background-image", "none");
            } else {
              await expect(shell).toHaveCSS("background-color", charcoal);
              if (target.name === "kit-about") {
                await expect(shell).toHaveCSS("color", "rgb(246, 241, 234)");
                await expect(cta).toHaveCSS("background-color", "rgb(255, 156, 54)");
                await expect(cta).toHaveCSS("color", "rgb(29, 11, 0)");
              } else {
                await expect(shell).toHaveCSS("background-image", /^radial-gradient\(/);
                await expect(cta).toHaveCSS("background-image", amber);
              }
            }
          }
          if (target.name === "kit-home" && viewport.name === "mobile" && state === "default") {
            await expect(page.locator("[data-kit-site-header]")).toHaveCSS(
              "background-color",
              "rgb(21, 16, 15)",
            );
          }
          await page.evaluate(() => (globalThis as any).document.fonts.ready);

          if (state === "keyboard-focus") {
            await page.keyboard.press("Tab");
            await expect(page.locator(".skip-link")).toBeFocused();
            await expect(page.locator(".skip-link")).toBeVisible();
          }
          const metrics = await shell.evaluate((shell: any) => {
            const browser = globalThis as any;
            const style = browser.getComputedStyle(shell);
            const focus = browser.getComputedStyle(browser.document.activeElement);
            return {
              fontFamily: style.fontFamily,
              fontSize: style.fontSize,
              lineHeight: style.lineHeight,
              // Probe the role consumed by shared button transitions, not an unused alias.
              motionBase: Number.parseFloat(style.getPropertyValue("--motion-duration-base")),
              overflow: browser.document.documentElement.scrollWidth > browser.innerWidth,
              outlineWidth: focus.outlineWidth,
              outlineOffset: focus.outlineOffset,
            };
          });
          if (target.name === "kit-about") {
            await expect(page.locator("#about-heading")).toHaveCSS(
              "font-family",
              /Mona Sans Content/,
            );
          } else {
            expect(metrics.fontFamily).toContain("Mona Sans");
          }
          expect(metrics.fontSize).toBe("16px");
          expect(metrics.lineHeight).toBe("24.8px");
          expect(metrics.overflow).toBe(false);
          if (state === "reduced-motion") expect(metrics.motionBase).toBe(0);
          else expect(metrics.motionBase).toBeGreaterThan(0);
          if (state === "keyboard-focus") {
            expect(metrics.outlineWidth).toBe("2px");
            expect(metrics.outlineOffset).toBe("3px");
          }
          expect(pageErrors).toEqual([]);

          const name = `ember-${target.name}-${viewport.size.width}-${state}`;
          await page.screenshot({
            path: testInfo.outputPath(`${name}.png`),
            fullPage:
              target.name === "kit-join" || (target.name === "kit-home" && state === "default"),
          });
          if (
            target.name === "kit-events" &&
            viewport.name === "mobile" &&
            (state === "default" || state === "forced-colors")
          ) {
            const menu = page.getByRole("link", { name: "Menu", exact: true });
            await menu.click();
            const currentNav = page.locator(".ember-header .main-nav a[aria-current]");
            await expect(currentNav).toBeVisible();
            await expect(currentNav).toHaveCSS("text-decoration-line", "underline");
            if (state === "default") {
              await expect(menu).toHaveCSS("background-color", ember);
              const join = page.locator(".menu-sheet .ember-header-join");
              await expect(join).toHaveCSS("color", onAccent);
              await expect(join).toHaveCSS("background-image", amber);
            }
            await page.screenshot({
              path: testInfo.outputPath(`${name}-menu.png`),
              animations: "disabled",
            });
          }
          if (target.name === "kit" && viewport.size.width === 390 && state === "default") {
            await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
            const header = page.locator("[data-kit-site-header]");
            await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
            await expect(header).toBeVisible();
            const bounds = await header.boundingBox();
            expect(bounds).not.toBeNull();
            expect(Math.abs(bounds?.y ?? Infinity)).toBeLessThanOrEqual(1);
            const surface = await header.evaluate((element) => {
              const style = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              const topmost = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 5);
              const sample = document.createElement("span");
              sample.style.backgroundColor = "var(--g0, var(--color-page))";
              element.appendChild(sample);
              const expectedBackground =
                element.id === "menu-sheet"
                  ? getComputedStyle(sample).backgroundColor
                  : getComputedStyle(element.closest(".base-theme")!).backgroundColor;
              sample.remove();
              return {
                background: style.backgroundColor,
                expectedBackground,
                opacity: style.opacity,
                coversContent: topmost !== null && element.contains(topmost),
              };
            });
            expect(surface.background).toBe(surface.expectedBackground);
            expect(surface.background).not.toBe("rgba(0, 0, 0, 0)");
            expect(surface.opacity).toBe("1");
            expect(surface.coversContent).toBe(true);
            await page.screenshot({
              path: testInfo.outputPath(`${name}-scrolled.png`),
              fullPage: false,
            });
            const scrollPadding = await page.evaluate(() =>
              Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop),
            );
            expect(scrollPadding).toBeGreaterThanOrEqual(bounds?.height ?? Infinity);
            const contentLink = page.locator("main a:visible").first();
            await contentLink.focus();
            await expect(contentLink).toBeFocused();
            const targetBounds = await contentLink.boundingBox();
            const headerBounds = await header.boundingBox();
            expect(targetBounds).not.toBeNull();
            expect(targetBounds?.y ?? -Infinity).toBeGreaterThanOrEqual(
              (headerBounds?.y ?? Infinity) + (headerBounds?.height ?? Infinity),
            );
          }
          const receipt = {
            sha: process.env.GITHUB_SHA,
            path: target.path,
            viewport: viewport.size,
            state,
            metrics,
          };
          writeFileSync(
            testInfo.outputPath(`${name}.json`),
            `${JSON.stringify(receipt, null, 2)}\n`,
          );
        });
      });
    }
  }
}
