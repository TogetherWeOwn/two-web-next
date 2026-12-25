import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { emptyGrid, type HeatGrid } from "../src/hotzones/aggregates";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/HotzoneGrid.svelte");
afterAll(cleanup);
const index = await createKitSsrRenderer("web/src/routes/hotzones/+page.svelte");
afterAll(index.cleanup);
const signal = await createKitSsrRenderer("web/src/routes/hotzones/[signal]/+page.svelte");
afterAll(signal.cleanup);
const shortcuts = { month: "2026-09", quarter: "2026-Q3" };
const renderKitGrid = (cells: HeatGrid, caption: string) =>
  withoutSvelteMarkers(renderPage({}, { cells, caption })).replace(/\n\s*/g, "");

const REGION = /<div\b[^>]*\bdata-hotzone-scroll\b[^>]*>/g;

const regionsOf = (html: string) => html.match(REGION) ?? [];

const expectContainedGrid = (html: string, caption: string) => {
  const labelled = `${caption} (hours in UTC)`;
  const region = `<div data-hotzone-scroll="" role="region" aria-label="${labelled}" tabindex="0">`;
  const start = html.indexOf(region);
  expect(start, `region for "${caption}"`).toBeGreaterThanOrEqual(0);
  const inner = html.slice(start + region.length);
  expect(inner.startsWith(`<table><caption>${labelled}</caption>`)).toBe(true);
  expect(inner.slice(0, inner.indexOf("</table>") + "</table>".length)).toContain("</tbody>");
  expect(inner.slice(inner.indexOf("</table>") + "</table>".length).startsWith("</div>")).toBe(
    true,
  );
};

describe("hot-zone grid scroll region", () => {
  it("Kit grid wraps one bare table in a labelled, focusable region", () => {
    const html = renderKitGrid(emptyGrid(), "Join activity for season all");
    expect(regionsOf(html)).toHaveLength(1);
    expectContainedGrid(html, "Join activity for season all");
    expect(html).not.toMatch(/<table\s/);
  });

  it("index wraps both grids, each labelled by its own caption", () => {
    const html = withoutSvelteMarkers(
      index.renderPage({
        shortcuts,
        appUrl: "https://example.test",
        season: "all",
        joins: emptyGrid(),
        joinsTotal: 0,
        eventCount: 0,
        voice: { state: "measured", cells: emptyGrid(), through: "2026-09-29T23:55:00.000Z" },
      }),
    ).replace(/\n\s*/g, "");
    expect(regionsOf(html)).toHaveLength(2);
    expect(html.match(/<table>/g)).toHaveLength(2);
    expectContainedGrid(html, "Join activity for season all");
    expectContainedGrid(html, "Average number of people in voice");
  });

  it.each([
    [
      { signal: "joins", total: 0, eventCount: 0, retentionNote: null },
      "Join activity for season all",
    ],
    [
      { signal: "voice", voice: { state: "measured", through: "2026-09-29T23:55:00.000Z" } },
      "Average number of people in voice",
    ],
  ] as const)("$signal signal page wraps its grid", (page, caption) => {
    const cells = emptyGrid();
    const data =
      page.signal === "joins" ? { ...page, cells } : { ...page, voice: { ...page.voice, cells } };
    const html = withoutSvelteMarkers(
      signal.renderPage({ appUrl: "https://example.test", season: "all", shortcuts, ...data }),
    ).replace(/\n\s*/g, "");
    expect(regionsOf(html)).toHaveLength(1);
    expectContainedGrid(html, caption);
  });

  it("schedule sheet contains the region and keeps the grid's 42rem desktop floor", () => {
    const css = readFileSync(new URL("../public/schedule-theme.css", import.meta.url), "utf8");
    const rule = css.match(/\.events-page \[data-hotzone-scroll\]\s*\{([^{}]*)\}/);
    expect(rule, "scoped scroll-region rule").not.toBeNull();
    expect(rule![1]).toMatch(/overflow-x:\s*auto/);
    expect(rule![1]).toMatch(/max-width:\s*100%/);
    expect(css).toMatch(/\.events-page table\s*\{[^{}]*min-width:\s*42rem/);
  });
});
