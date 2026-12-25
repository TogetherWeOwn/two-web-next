// route-inventory: GET /events/past
import { siteApp } from "./helpers/site-app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import {
  EVENTS_SEARCH_TOO_LONG_COPY,
  PAST_EVENTS_COPY,
  PAST_EVENTS_EMPTY_TESTID,
  PAST_EVENTS_OUT_OF_RANGE_TESTID,
  pastEventsOutOfRangeCopy,
} from "../src/islands/contracts";
import {
  ARCHIVE_NOW,
  ARCHIVE_ORIGIN,
  ARCHIVE_QUERY,
  archiveReadFixture,
  archiveRows,
  eventKeys,
  firstMatchKeys,
  linksIn,
} from "./helpers/past-archive-search-acceptance";

vi.mock("../src/events/search-log", async (original) => ({
  ...(await original<typeof import("../src/events/search-log")>()),
  recordSearch: vi.fn(async () => {}),
}));

beforeEach(() => {
  __resetAnonEventCacheForTests();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ARCHIVE_NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const searchPath = (q = ARCHIVE_QUERY, page = 1) =>
  `/events/past?${new URLSearchParams({ q, page: String(page) })}`;

const attr = (tag: string, name: string): string | null => {
  const match = new RegExp(`${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "i").exec(tag);
  if (!match) return null;
  const raw = match[1]!;
  return raw.startsWith('"') || raw.startsWith("'") ? raw.slice(1, -1) : raw;
};

function islandSection(html: string): string {
  const match = /<section\b[^>]*data-island="past-events"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  expect(match, "expected the past-events island section").toBeTruthy();
  return match![1]!;
}

function formsIn(html: string): { method: string | null; action: URL; body: string }[] {
  return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].map((m) => ({
    method: attr(m[1]!, "method"),
    action: new URL(
      (attr(m[1]!, "action") ?? "/events/past").replaceAll("&amp;", "&"),
      ARCHIVE_ORIGIN,
    ),
    body: m[2]!,
  }));
}

const inputsNamed = (formBody: string, name: string): string[] =>
  [...formBody.matchAll(/<input\b([^>]*)>/g)]
    .map((m) => m[1]!)
    .filter((tag) => attr(tag, "name") === name);

function hasSubmit(formBody: string): boolean {
  const buttons = [...formBody.matchAll(/<button\b([^>]*)>/g)].map((m) => m[1]!);
  if (
    buttons.some((tag) => {
      const type = attr(tag, "type");
      return type === null || type.toLowerCase() === "submit";
    })
  )
    return true;
  return [...formBody.matchAll(/<input\b([^>]*)>/g)]
    .map((m) => m[1]!)
    .some((tag) => ["submit", "image"].includes(attr(tag, "type")?.toLowerCase() ?? ""));
}

function pagerNav(html: string): string {
  const match = /<nav\b[^>]*data-archive-pager[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  expect(match, "expected a [data-archive-pager] nav").toBeTruthy();
  return match![1]!;
}

// Valueless zone attributes render bare or with an explicit value;
// the lookahead accepts all three spellings but never a longer name.
const zoneCount = (html: string, zone: string): number =>
  [...html.matchAll(new RegExp(`${zone}(?=[\\s>=])`, "g"))].length;

function canonicalsIn(html: string): string[] {
  return [...html.matchAll(/<link\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => attr(tag, "rel") === "canonical")
    .map((tag) => attr(tag, "href")!.replaceAll("&amp;", "&"));
}

function ogUrlsIn(html: string): string[] {
  return [...html.matchAll(/<meta\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => attr(tag, "property") === "og:url")
    .map((tag) => attr(tag, "content")!.replaceAll("&amp;", "&"));
}

function expectSearchForm(html: string, expectedQuery?: string) {
  const searchForms = formsIn(islandSection(html)).filter(
    (form) => inputsNamed(form.body, "q").length > 0,
  );
  expect(searchForms, "expected exactly one archive search form").toHaveLength(1);
  const form = searchForms[0]!;
  expect(["get", null].includes(form.method?.toLowerCase() ?? null)).toBe(true);
  expect(form.action.pathname).toBe("/events/past");
  expect(form.action.searchParams.has("page")).toBe(false);
  expect(form.action.searchParams.has("q")).toBe(false);
  const qInputs = inputsNamed(form.body, "q");
  expect(qInputs).toHaveLength(1);
  expect(attr(qInputs[0]!, "type")?.toLowerCase() ?? "text").not.toBe("hidden");
  if (expectedQuery !== undefined) {
    expect(attr(qInputs[0]!, "value")).toBe(expectedQuery);
  }
  expect(inputsNamed(form.body, "page")).toHaveLength(0);
  expect(hasSubmit(form.body)).toBe(true);
  return form;
}

describe("Kit searchable past page", () => {
  it.each(["/events/past", searchPath(ARCHIVE_QUERY, 1), searchPath(ARCHIVE_QUERY, 2)])(
    "renders one GET search form with a q field and no page state on %s",
    async (path) => {
      const source = archiveReadFixture();
      const html = await (await siteApp.request(path, {}, source.env)).text();
      expectSearchForm(html, path === "/events/past" ? "" : ARCHIVE_QUERY);
    },
  );

  it("renders the search form on empty and out-of-range states, not just result pages", async () => {
    const source = archiveReadFixture();
    source.replaceRows([]);
    expectSearchForm(await (await siteApp.request("/events/past", {}, source.env)).text(), "");
    source.replaceRows(archiveRows());
    expectSearchForm(
      await (await siteApp.request(searchPath(ARCHIVE_QUERY, 999), {}, source.env)).text(),
      ARCHIVE_QUERY,
    );
  });

  it("submits a fresh search to page one with q carried into the pager", async () => {
    const source = archiveReadFixture();
    const landing = await (await siteApp.request("/events/past", {}, source.env)).text();
    const form = expectSearchForm(landing, "");
    const submit = new URL(form.action.href);
    submit.searchParams.set("q", ARCHIVE_QUERY);
    expect(submit.pathname).toBe("/events/past");
    expect(submit.searchParams.has("page")).toBe(false);
    const results = await siteApp.request(submit.pathname + submit.search, {}, source.env);
    expect(results.status).toBe(200);
    const html = await results.text();
    expect(html).toContain('data-page="1"');
    expect(eventKeys(html)).toEqual(firstMatchKeys);
    const pager = linksIn(html).filter((link) => link.pager);
    expect(pager).toHaveLength(1);
    expect(pager[0]!.url.searchParams.get("q")).toBe(ARCHIVE_QUERY);
  });

  it.each([
    ["/events/past", "Page 1 of 3"],
    [searchPath(ARCHIVE_QUERY, 1), "Page 1 of 2"],
    [searchPath(ARCHIVE_QUERY, 2), "Page 2 of 2"],
  ])("shows pager position %s on %s", async (path, position) => {
    const source = archiveReadFixture();
    const html = await (await siteApp.request(path, {}, source.env)).text();
    expect(pagerNav(html)).toContain(position);
  });

  it("preserves the Newer/Older pager links on plain and searched pages", async () => {
    const source = archiveReadFixture();
    const plain = await (await siteApp.request("/events/past", {}, source.env)).text();
    expect(linksIn(plain).filter((link) => link.pager)).toHaveLength(1);
    const older = linksIn(plain).find((link) => link.pager)!;
    expect(older.label).toBe("Older");
    expect(older.url.pathname + older.url.search).toBe("/events/past?page=2");
    const first = await (
      await siteApp.request(searchPath(ARCHIVE_QUERY, 1), {}, source.env)
    ).text();
    const firstPager = linksIn(first).filter((link) => link.pager);
    expect(firstPager).toHaveLength(1);
    expect(firstPager[0]!.label).toBe("Older");
    expect(firstPager[0]!.url.searchParams.get("page")).toBe("2");
    expect(firstPager[0]!.url.searchParams.get("q")).toBe(ARCHIVE_QUERY);
    const second = await (
      await siteApp.request(searchPath(ARCHIVE_QUERY, 2), {}, source.env)
    ).text();
    const secondPager = linksIn(second).filter((link) => link.pager);
    expect(secondPager).toHaveLength(1);
    expect(secondPager[0]!.label).toBe("Newer");
    expect(secondPager[0]!.url.searchParams.get("page")).toBeNull();
    expect(secondPager[0]!.url.searchParams.get("q")).toBe(ARCHIVE_QUERY);
  });

  it("keeps the empty-search copy and clear-search recovery distinct from out-of-range", async () => {
    const source = archiveReadFixture();
    const response = await siteApp.request(searchPath("no such meeting"), {}, source.env);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(eventKeys(html)).toEqual([]);
    expect(html).toContain("No past events match “no such meeting”.");
    expect(html).not.toContain(PAST_EVENTS_OUT_OF_RANGE_TESTID);
    expect(html).not.toContain(PAST_EVENTS_COPY.empty);
    expect(pagerNav(html)).not.toMatch(/Page \d+ of/);
    const clear = linksIn(html).find(
      (link) =>
        link.url.pathname === "/events/past" &&
        !link.url.searchParams.get("q") &&
        (link.url.searchParams.get("page") ?? "1") === "1" &&
        link.label.length > 0,
    );
    expect(clear, "expected a clear-search recovery link").toBeDefined();
  });

  it("keeps the never-run archive copy, join pitch and bare canonical", async () => {
    const source = archiveReadFixture();
    source.replaceRows([]);
    const html = await (await siteApp.request("/events/past", {}, source.env)).text();
    expect(eventKeys(html)).toEqual([]);
    expect(html).toContain(`data-testid="${PAST_EVENTS_EMPTY_TESTID}"`);
    expect(html).toContain(PAST_EVENTS_COPY.empty);
    expect(html).toContain(PAST_EVENTS_COPY.join);
    expect(pagerNav(html)).not.toMatch(/Page \d+ of/);
    expect(canonicalsIn(html)).toEqual([`${ARCHIVE_ORIGIN}/events/past`]);
  });

  it("keeps the out-of-range copy, total and q-carrying recovery on searched far pages", async () => {
    const source = archiveReadFixture();
    const html = await (
      await siteApp.request(searchPath(ARCHIVE_QUERY, 999), {}, source.env)
    ).text();
    expect(eventKeys(html)).toEqual([]);
    expect(html).toContain(`data-testid="${PAST_EVENTS_OUT_OF_RANGE_TESTID}"`);
    expect(html).toContain(pastEventsOutOfRangeCopy(999, 2));
    expect(html).toContain('data-page="999"');
    expect(html).toContain('data-total-pages="2"');
    const recovery = linksIn(html).find((link) => link.pager);
    expect(recovery, "expected a q-carrying recovery pager link").toBeDefined();
    expect(recovery!.url.searchParams.get("q")).toBe(ARCHIVE_QUERY);
    expect(Number(recovery!.url.searchParams.get("page") ?? 1)).toBeLessThanOrEqual(2);
    expect(canonicalsIn(html)).toEqual([`${ARCHIVE_ORIGIN}/events/past?page=999&q=Raid++night`]);
  });

  it("keeps the fragment-turn inputs consistent on searched pages", async () => {
    const source = archiveReadFixture();
    const html = await (await siteApp.request(searchPath(ARCHIVE_QUERY, 2), {}, source.env)).text();
    for (const zone of ["data-archive-state", "data-archive-list", "data-archive-pager"]) {
      expect(zoneCount(html, zone), `expected exactly one ${zone}`).toBe(1);
    }
    expect(html).toContain(`data-query="${ARCHIVE_QUERY}"`);
    expect(html).toContain('data-page="2"');
    expect(html).toContain('data-total-pages="2"');
    const canonical = `${ARCHIVE_ORIGIN}/events/past?page=2&q=Raid++night`;
    expect(canonicalsIn(html)).toEqual([canonical]);
    expect(ogUrlsIn(html)).toEqual([canonical]);
  });

  it("leaves the overlong-q 422 path untouched: reject before reads", async () => {
    const source = archiveReadFixture();
    const response = await siteApp.request(searchPath("x".repeat(256)), {}, source.env);
    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).not.toContain("public");
    expect(source.statements).toEqual([]);
    expect(await response.text()).toContain(EVENTS_SEARCH_TOO_LONG_COPY);
  });
});
