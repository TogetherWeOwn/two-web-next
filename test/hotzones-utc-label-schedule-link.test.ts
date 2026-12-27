import { afterAll, describe, expect, it } from "vitest";
import { emptyGrid, type HeatGrid } from "../src/hotzones/aggregates";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/HotzoneGrid.svelte");
afterAll(cleanup);
const index = await createKitSsrRenderer("web/src/routes/hotzones/+page.svelte");
afterAll(index.cleanup);
const shortcuts = { month: "2026-09", quarter: "2026-Q3" };
const renderKitGrid = (cells: HeatGrid, caption: string) =>
  withoutSvelteMarkers(renderPage({}, { cells, caption })).replace(/\n\s*/g, "");

const UTC_SUFFIX = " (hours in UTC)";

describe("hot-zone grid UTC labelling", () => {
  it("Kit grid labels the caption and the region name as UTC", () => {
    const html = renderKitGrid(emptyGrid(), "Join activity for season all");
    expect(html).toContain(`<caption>Join activity for season all${UTC_SUFFIX}</caption>`);
    expect(html).toContain(`aria-label="Join activity for season all${UTC_SUFFIX}"`);
    expect(html).toContain('<th scope="col">Day (UTC)</th>');
    expect(html).toContain('<th scope="col">00</th>');
    expect(html).toContain('<th scope="col">23</th>');
  });

  it("index labels both grids as UTC and keeps the season help accurate", () => {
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
    for (const base of ["Join activity for season all", "Average number of people in voice"]) {
      expect(html).toContain(`<caption>${base}${UTC_SUFFIX}</caption>`);
      expect(html).toContain(`aria-label="${base}${UTC_SUFFIX}"`);
    }
    expect(html).toContain("Shortcuts use UTC.");
  });

  it("renders the same cell numbers, only labelled", () => {
    const cells = emptyGrid();
    cells[1]![20] = 7;
    cells[6]![0] = 3;
    const html = renderKitGrid(cells, "Join activity for season all");
    const tds = [...html.matchAll(/<td(?: data-heat="\d+")?>(\d+)<\/td>/g)].map((m) =>
      Number(m[1]),
    );
    expect(tds).toHaveLength(168);
    expect(tds.reduce((a, b) => a + b, 0)).toBe(10);
    expect(tds[1 * 24 + 20]).toBe(7);
    expect(tds[6 * 24 + 0]).toBe(3);
  });
});

const calendar = await createKitSsrRenderer("web/src/lib/CalendarControls.svelte");
afterAll(calendar.cleanup);
describe("schedule head hot-zones link", () => {
  const state = { view: "list", month: "2026-10", q: "", past: false, page: 1 } as const;

  const renderControls = (q: string) =>
    withoutSvelteMarkers(
      calendar.renderPage(
        {},
        {
          state: { ...state, q },
          appUrl: "https://example.test",
          games: [],
          gameFilter: null,
          searching: q !== "",
          pastCount: 0,
          emptyState: null,
          hasVisibleResults: true,
          outOfRange: false,
        },
      ),
    );
  it("renders exactly one Hot zones link to /hotzones beside the feed links", () => {
    const html = renderControls("");
    const hits = [...html.matchAll(/<a href="\/hotzones">Hot zones<\/a>/g)];
    expect(hits).toHaveLength(1);
    const ics = html.indexOf("Download calendar (.ics)");
    const rss = html.indexOf("RSS feed");
    expect(rss).toBeGreaterThanOrEqual(0);
    expect(ics).toBeGreaterThan(rss);
    expect(html.indexOf('<a href="/hotzones">Hot zones</a>')).toBeGreaterThan(ics);
    expect(html).toContain('data-cal-zone="head"');
  });

  it("keeps the link in a searched schedule head", () => {
    const html = renderControls("raid");
    expect(html).toContain('<a href="/hotzones">Hot zones</a>');
  });
});
