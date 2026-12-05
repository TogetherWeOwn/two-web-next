// Protected acceptance/visual spec, imported by the existing Kit visual entrypoint.
// Offline actual SSR twins, served CSS, synthetic Overall/relative rankings.
// Catches: absent viewer styling, color-only forced-colors marking, and headers
// that scroll out of view. Baselines belong to the implementation PR, from CI.
import { expect, test } from "@playwright/test";
import { textContrast } from "../../ci/a11y-interactions.mjs";
import {
  memberBoardDocument,
  prepareMemberBoardFixtures,
  VIEWER,
} from "../../test/fixtures/member-board-viewer";

test.beforeAll(prepareMemberBoardFixtures);

const viewports = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

// String browser expressions follow the existing no-DOM-lib test harness.
// Compare the SAME row with/without aria-current: adjacent-row zebra striping
// must not be mistaken for a viewer highlight. Include cells/pseudo-elements.
const markerProbe = `(() => {
  const row = document.querySelector('tbody tr[aria-current="true"]');
  const elements = [row, ...row.querySelectorAll("td, th")];
  const transparent = color => color === "transparent" || color === "rgba(0, 0, 0, 0)";
  const signatures = () => elements.flatMap(element =>
    [null, "::before", "::after"].map(pseudo => {
      const style = getComputedStyle(element, pseudo);
      const drawn = !pseudo || (style.content !== "none" && style.content !== "normal");
      const edges = ["outline", "border-top", "border-right", "border-bottom", "border-left"]
        .filter(edge => Number.parseFloat(style.getPropertyValue(edge + "-width")) > 0 &&
          !["none", "hidden"].includes(style.getPropertyValue(edge + "-style")) &&
          !transparent(style.getPropertyValue(edge + "-color")));
      return {
        edgeShape: drawn ? edges.map(edge => [edge, style.getPropertyValue(edge + "-width"),
          style.getPropertyValue(edge + "-style")].join(":")).join(";") : "",
        edgeColor: drawn ? edges.map(edge => style.getPropertyValue(edge + "-color")).join(";") : "",
        background: drawn && !transparent(style.backgroundColor) ? style.backgroundColor : "",
        shadow: drawn ? style.boxShadow : "none",
      };
    }));
  const marked = signatures();
  row.removeAttribute("aria-current");
  const ordinary = signatures();
  row.setAttribute("aria-current", "true");
  return {
    visible: marked.some((style, index) => JSON.stringify(style) !== JSON.stringify(ordinary[index])),
    nonColor: marked.some((style, index) => style.edgeShape !== "" && style.edgeShape !== ordinary[index].edgeShape),
  };
})()`;

const scrollProbe = `(async () => {
  const element = document.querySelector("table");
  const headers = [...element.querySelectorAll("thead th")];
  const firstRow = element.querySelector("tbody tr");
  // Add scroll runway, not table height: the header must stick within the real table.
  const runway = document.createElement("div");
  runway.style.height = "1000px";
  document.body.append(runway);
  let scroller = element.parentElement;
  while (scroller && scroller !== document.body) {
    if (/auto|scroll/.test(getComputedStyle(scroller).overflowY) &&
      scroller.scrollHeight > scroller.clientHeight) break;
    scroller = scroller.parentElement;
  }
  const inner = scroller && scroller !== document.body ? scroller : null;
  element.scrollIntoView({ block: "start" });
  const before = firstRow.getBoundingClientRect().top;
  if (inner) inner.scrollTop += 120;
  else window.scrollBy(0, 120);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const shell = document.querySelector("[data-kit-site-header]");
  const shellBottom = shell && getComputedStyle(shell).position === "sticky" ? shell.getBoundingClientRect().bottom : 0;
  const top = Math.max(shellBottom, inner?.getBoundingClientRect().top ?? 0);
  const menu = shell?.querySelector("#kit-menu");
  const menuBox = menu?.getBoundingClientRect();
  const result = {
    shellBottom,
    menuHit: menuBox && menu.contains(document.elementFromPoint(
      menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2,
    )),
    moved: before - firstRow.getBoundingClientRect().top,
    headers: headers.map(header => ({ top: header.getBoundingClientRect().top,
      bottom: header.getBoundingClientRect().bottom, text: header.textContent.trim() })),
    top,
    tableBottom: element.getBoundingClientRect().bottom,
  };
  // Keep the runway until the browser context closes, so the screenshot's scroll
  // position cannot clamp back up on the shorter relative board.
  return result;
})()`;

// Sticky headers paint over scrolled body rows: their computed background
// must be opaque, or row text shows through the header text.
const headerBackgroundProbe = `(() => {
  const headers = [...document.querySelectorAll("thead th")];
  return headers.map((header) => getComputedStyle(header).backgroundColor);
})()`;

// Flatten the solid CSS background layers behind the text into opaque sRGB.
const contrastProbeSetup = `
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  canvas.style.colorScheme = getComputedStyle(document.documentElement).colorScheme;
  const pixel = canvas.getContext("2d", { willReadFrequently: true });
  const backgroundBehind = (element) => {
    pixel.clearRect(0, 0, 1, 1);
    pixel.globalCompositeOperation = "destination-over";
    for (let layer = element; layer; layer = layer.parentElement) {
      pixel.fillStyle = getComputedStyle(layer).backgroundColor;
      pixel.fillRect(0, 0, 1, 1);
    }
    pixel.fillStyle = "Canvas";
    pixel.fillRect(0, 0, 1, 1);
    const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
    return "rgb(" + [red, green, blue].join(", ") + ")";
  };
  const textColors = (element) => ({
    ink: getComputedStyle(element).color,
    ground: backgroundBehind(element),
  });
`;

const rankedContrastProbe = `(() => {
  ${contrastProbeSetup}
  const table = document.querySelector("main table");
  const row = table.querySelector('tbody tr[aria-current="true"]');
  return {
    headers: [...table.querySelectorAll("thead th")].map(textColors),
    viewer: [...row.cells].map(textColors),
    viewerGround: backgroundBehind(row),
    viewerOutline: getComputedStyle(row).outlineColor,
    tableGround: backgroundBehind(table),
  };
})()`;

const statusContrastProbe = `(() => {
  ${contrastProbeSetup}
  const status = document.querySelector('main p[role="status"]');
  return {
    text: [status, ...status.querySelectorAll("a")].map(textColors),
    ground: backgroundBehind(status),
    edge: getComputedStyle(status).borderInlineStartColor,
  };
})()`;

type TextColors = { ink: string; ground: string };

type ScrolledBoard = {
  moved: number;
  headers: Array<{ top: number; bottom: number; text: string }>;
  top: number;
  tableBottom: number;
  shellBottom: number;
  menuHit?: boolean;
};

for (const twin of ["hono", "kit"] as const) {
  for (const scope of ["overall", "relative"] as const) {
    for (const viewport of viewports) {
      for (const forcedColors of ["none", "active"] as const) {
        const label = `${twin}-${scope}-${viewport.name}-${forcedColors}`;
        test(`${label}: viewer marker, readable scrolled header and visual baseline`, async ({
          browser,
        }) => {
          const context = await browser.newContext({ viewport, forcedColors });
          try {
            await context.route("**/*", (route) => route.abort("blockedbyclient"));
            const page = await context.newPage();
            await page.setContent(memberBoardDocument(twin, scope));
            const viewer = page.locator('tbody tr[aria-current="true"]');
            await expect(viewer).toHaveCount(1);
            await expect(viewer).toContainText(VIEWER);
            const marker = await page.evaluate<{ visible: boolean; nonColor: boolean }>(
              markerProbe,
            );
            expect
              .soft(
                marker.visible,
                `${label}: viewer needs a visible marker, not aria-current alone`,
              )
              .toBe(true);
            if (forcedColors === "active") {
              expect
                .soft(marker.nonColor, `${label}: forced colors needs a distinct outline/border`)
                .toBe(true);
            }

            await expect(page.locator("table").filter({ has: viewer })).toHaveCount(1);
            const scrolled = await page.evaluate<ScrolledBoard>(scrollProbe);
            if (twin === "kit" && viewport.name === "mobile") {
              expect.soft(scrolled.menuHit, "Menu remains reachable while scrolling").toBe(true);
              for (const header of scrolled.headers) {
                expect
                  .soft(header.top, "Board headings clear the compact site header")
                  .toBeGreaterThanOrEqual(Math.max(60, scrolled.shellBottom));
              }
            }
            expect(
              scrolled.moved,
              `${label}: fixture must actually scroll body rows`,
            ).toBeGreaterThan(80);
            expect(
              scrolled.tableBottom,
              `${label}: still scrolling within the table`,
            ).toBeGreaterThan(scrolled.top + 50);
            expect(scrolled.headers.length).toBeGreaterThan(0);
            for (const header of scrolled.headers) {
              expect
                .soft(header.top, `${label}: header must remain inside the visible scrollport`)
                .toBeGreaterThanOrEqual(scrolled.top - 1);
              expect
                .soft(header.bottom, `${label}: readable header after scroll`)
                .toBeGreaterThan(scrolled.top + 10);
              expect(header.text).not.toBe("");
            }
            if (forcedColors === "none") {
              // Missing theme tokens resolve --surface to transparent: the
              // header sticks but body rows show through. Soft, like the
              // other behavior assertions, so the screenshot keeps the
              // overlap evidence for CI review.
              const backgrounds = await page.evaluate<string[]>(headerBackgroundProbe);
              expect(backgrounds.length).toBeGreaterThan(0);
              for (const background of backgrounds) {
                const parts =
                  background
                    .match(/^rgba?\(([^)]+)\)$/)?.[1]
                    ?.split(",")
                    .map((part) => part.trim()) ?? [];
                const alpha =
                  parts.length === 4
                    ? Number.parseFloat(parts[3] ?? "0")
                    : parts.length === 3
                      ? 1
                      : 0;
                expect
                  .soft(alpha, `${label}: sticky header must be opaque, got ${background}`)
                  .toBe(1);
              }
            }
            expect
              .soft(
                await page.locator("html").evaluate((element) => element.scrollWidth),
                `${label}: no mobile document overflow`,
              )
              .toBeLessThanOrEqual(viewport.width);
            await expect(viewer).toBeInViewport();

            // Soft assertions retain actuals of both missing behaviors for CI review.
            await expect.soft(page).toHaveScreenshot(`member-board-viewer-${label}.png`, {
              fullPage: false,
              animations: "disabled",
              caret: "hide",
            });
          } finally {
            await context.close();
          }
        });
      }
    }
  }
}

for (const { name, ...viewport } of viewports) {
  for (const sparks of [false, true]) {
    const board = sparks ? "Rooms Sparked" : "Events";
    test(`Kit ${board} Ember results @ ${name}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.route("**/*", (route) => route.abort("blockedbyclient"));
      const render = (overrides = {}) =>
        page.setContent(memberBoardDocument("kit", "overall", { sparks, ...overrides }));

      await render();
      const table = page.getByRole("table");
      const headers = table.getByRole("columnheader");
      await expect(headers).toHaveText(["Rank", "Member", sparks ? "Rooms Sparked" : "Going"]);
      const viewer = table.getByRole("row").filter({
        has: page.getByRole("rowheader", { name: `${VIEWER} (you)`, exact: true }),
      });
      await expect(viewer).toHaveAttribute("aria-current", "true");

      const scrolled = await page.evaluate<ScrolledBoard>(scrollProbe);
      expect(scrolled.moved).toBeGreaterThan(80);
      for (const { top, bottom } of scrolled.headers) {
        expect(top).toBeGreaterThanOrEqual(scrolled.top - 1);
        expect(bottom).toBeGreaterThan(scrolled.top + 10);
      }
      await expect(viewer).toBeInViewport();

      const colors = await page.evaluate<{
        headers: TextColors[];
        viewer: TextColors[];
        viewerGround: string;
        viewerOutline: string;
        tableGround: string;
      }>(rankedContrastProbe);
      for (const { ink, ground } of colors.headers) {
        expect(ground).not.toBe(colors.tableGround);
        expect(textContrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
      }
      for (const { ink, ground } of colors.viewer) {
        expect(textContrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
      }
      for (const ground of [colors.viewerGround, colors.tableGround]) {
        expect(textContrast(colors.viewerOutline, ground)).toBeGreaterThanOrEqual(3);
      }
      await page.emulateMedia({ forcedColors: "active" });
      await expect(page.getByRole("rowheader", { name: `${VIEWER} (you)` })).toBeVisible();
      expect(await page.evaluate<{ nonColor: boolean }>(markerProbe)).toMatchObject({
        nonColor: true,
      });
      await page.emulateMedia({ forcedColors: "none" });
      await expect(page.locator("html")).toHaveJSProperty("scrollWidth", viewport.width);

      for (const available of [true, false]) {
        await render(available ? { rows: [] } : { available });
        const status = page.getByRole("status");
        await expect(status).toHaveText(
          available
            ? sparks
              ? "Nobody is ranked for Rooms Sparked yet."
              : "Nobody is ranked for this season and game yet. Browse events to get ranked."
            : "Rankings are temporarily unavailable.",
        );
        await expect(table).toHaveCount(0);
        const colors = await page.evaluate<{ text: TextColors[]; ground: string; edge: string }>(
          statusContrastProbe,
        );
        expect(textContrast(colors.edge, colors.ground)).toBeGreaterThanOrEqual(3);
        for (const { ink, ground } of colors.text) {
          expect(textContrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          await page.locator("html").evaluate((element) => element.scrollWidth),
        ).toBeLessThanOrEqual(viewport.width);
      }
    });
  }
}
