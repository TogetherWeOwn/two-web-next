import { describe, expect, it } from "vitest";
import {
  OPEN_LOBBY_EXAMPLE,
  overlapSummary,
  planSquad,
  plannerPath,
  REGIONS,
} from "../src/timezone-planner";

import { afterAll } from "vitest";
const planner = await createKitSsrRenderer("web/src/lib/TimezonePlanner.svelte");
afterAll(planner.cleanup);
import { withoutSvelteMarkers } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const origin = "https://next.example.test";
const params = (query: string) => new URLSearchParams(query);

describe("squad timezone calculations", () => {
  it("finds a shared Saturday evening for four US regions", () => {
    const plan = planSquad(
      params("date=2027-01-09&region=us-central&region=us-west&region=us-mountain&region=us-east"),
    );
    expect(plan.windows).toEqual(["Sat, 8:00 PM CST – Sat, 11:00 PM CST"]);
    expect(plan.localTimes).toEqual([
      "Sat, 8:00 PM CST",
      "Sat, 6:00 PM PST",
      "Sat, 7:00 PM MST",
      "Sat, 9:00 PM EST",
    ]);
    expect(planSquad(new URL(plannerPath(plan), origin).searchParams)).toEqual(plan);
  });

  it("keeps start instants distinct around daylight-saving transitions", () => {
    const spring = planSquad(params("date=2027-03-14"));
    expect(spring.slots).toHaveLength(46);
    expect(spring.slots.some(({ label }) => label.includes(", 2:00 AM"))).toBe(false);
    const fall = planSquad(params("date=2026-11-01"));
    expect(fall.slots).toHaveLength(50);
    expect(
      fall.slots.filter(({ label }) => label.includes(", 1:30 AM")).map(({ label }) => label),
    ).toEqual(["Sun, 1:30 AM CDT", "Sun, 1:30 AM CST"]);
  });

  it("handles a half-hour zone and the local day rollover when there is no shared evening", () => {
    const plan = planSquad(params("date=2027-01-09&region=us-central&region=india"));
    expect(plan.windows).toEqual([]);
    expect(plan.localTimes).toEqual(["Sat, 2:00 PM CST", "Sun, 1:30 AM GMT+5:30"]);
  });

  it("defaults malformed dates and times and only reads four region slots", () => {
    const junk = params(
      "date=2027-02-31&at=NaN&region=__proto__&region=uk&region=&region=us-west&region=japan",
    );
    const plan = planSquad(junk, Date.UTC(2027, 0, 5, 12));
    expect(plan.date).toBe("2027-01-09");
    expect(plan.regions).toEqual(["us-west", "us-east"]);
    expect(plan.slots.some(({ at }) => at === plan.at)).toBe(true);
  });

  it("drops the UK and Central Europe presets but still opens links that name them", async () => {
    expect(Object.keys(REGIONS)).toEqual([
      "us-central",
      "us-east",
      "us-west",
      "us-mountain",
      "india",
      "japan",
      "au-east",
      "nz",
    ]);
    for (const [query, regions] of [
      ["region=uk&region=eu-central", ["us-central", "us-east"]],
      ["region=us-central&region=uk", ["us-central", "us-east"]],
      ["region=eu-central&region=japan", ["japan", "us-east"]],
    ] as const) {
      const plan = planSquad(params(`date=2027-01-09&at=1799524800&${query}`));
      expect(plan.regions).toEqual(regions);
      const html = withoutSvelteMarkers(planner.renderPage({}, { plan }));
      expect(html).toContain("&lt;t:");
      expect(html).not.toMatch(/value="(?:uk|eu-central)"/);
    }
  });

  it("formats one winter lobby instant as all three Discord codes", () => {
    const { searchParams } = new URL(plannerPath(OPEN_LOBBY_EXAMPLE), origin);
    const plan = planSquad(searchParams);
    expect(plan.localTimes).toEqual(["Sat, 2:00 PM CST", "Sat, 3:00 PM EST"]);
    expect(plan.timestamps.map(({ code }) => code)).toEqual([
      "<t:1799524800:F>",
      "<t:1799524800:R>",
      "<t:1799524800:t>",
    ]);
  });
});

it("renders the Kit planner with the hooks its script reads", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/TimezonePlanner.svelte");
  try {
    const { searchParams } = new URL(plannerPath(OPEN_LOBBY_EXAMPLE), origin);
    const html = withoutSvelteMarkers(renderPage({}, { plan: planSquad(searchParams) }));
    expect(html).toContain('<option value="1799524800" selected="">');
    expect(html).toMatch(/<div data-player="1"><dt>[^<]+<\/dt>\s*<dd>Sat, 3:00 PM EST<\/dd>/);
    expect(html).toMatch(/<div data-player="3" hidden/);
    expect(html).toContain('<code id="planner-copy-t">&lt;t:1799524800:t></code>');
    expect(html).toContain('<script src="/islands/timezone-planner.js" defer></script>');

    const noOverlap = planSquad(params("date=2027-01-09&region=us-central&region=india"));
    expect(renderPage({}, { plan: noOverlap })).toContain(
      `data-overlap="" role="status">${overlapSummary(noOverlap)}</p>`,
    );
  } finally {
    cleanup();
  }
});

it("renders the starter selections and Discord codes in the SSR component", async () => {
  const plan = planSquad(new URL(plannerPath(OPEN_LOBBY_EXAMPLE), origin).searchParams);
  const html = withoutSvelteMarkers(planner.renderPage({}, { plan }));
  expect(html).toContain('name="region"');
  expect(html).toContain('value="1799524800" selected=""');
  expect(html).toContain("Sat, 3:00 PM EST");
  expect(html).toContain("&lt;t:1799524800:t>");
});
