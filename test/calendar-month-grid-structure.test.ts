import { renderMonthGrid } from "./helpers/event-pages";
import { defaultTreeAdapter, parseFragment, serialize } from "parse5";
import { expect, it } from "vitest";

it("keeps the month table inside the focusable region after the jump form", async () => {
  const html = renderMonthGrid({
    state: { view: "calendar", month: "2030-01", q: "", game: "", past: false, page: 1 },
    rows: [],
    zone: "UTC",
    now: new Date("2030-01-15T12:00:00Z"),
  });

  const { isElementNode } = defaultTreeAdapter;
  const [calendar] = parseFragment(html).childNodes.filter(isElementNode);
  const siblings = calendar!.childNodes.filter(isElementNode);
  expect(siblings.map((node) => node.tagName)).toEqual(["p", "form", "div"]);
  expect(siblings[1]!.attrs).toContainEqual({ name: "data-testid", value: "calendar-month-jump" });

  const container = siblings[2]!;
  const [frame] = container.childNodes.filter(isElementNode);
  const [hint, region] = frame!.childNodes.filter(isElementNode);
  expect(serialize(hint!)).toBe("Scroll sideways to see the full calendar");
  expect(Object.fromEntries(region!.attrs.map(({ name, value }) => [name, value]))).toMatchObject({
    role: "region",
    "aria-label": "Events calendar",
    tabindex: "0",
    "data-testid": "events-calendar-scroll",
  });

  const tables = region!.childNodes.filter(isElementNode);
  expect(tables.map((node) => node.tagName)).toEqual(["table"]);
  const table = tables[0]!;
  expect(table.attrs).toContainEqual({ name: "data-testid", value: "events-calendar-grid" });
  const parts = table.childNodes.filter(isElementNode);
  expect(parts.map((node) => node.tagName)).toEqual(["caption", "thead", "tbody"]);
  expect(serialize(parts[0]!)).toBe("January 2030");
});
