// route-inventory: GET /events
// route-inventory: GET /events/past
import { siteApp } from "./helpers/site-app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import {
  EVENTS_SEARCH_TOO_LONG_COPY,
  PAST_EVENTS_EMPTY_TESTID,
  PAST_EVENTS_OUT_OF_RANGE_TESTID,
} from "../src/islands/contracts";
import {
  ARCHIVE_NOW,
  ARCHIVE_QUERY,
  archiveReadFixture,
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

const PAST_SEARCH_MISS_TESTID = "past-events-search-miss";
const MISS_QUERY = "no such meeting";

const searchPath = (q: string, page = 1) =>
  `/events/past?${new URLSearchParams({ q, page: String(page) })}`;

function missBlock(html: string): string | null {
  const match = new RegExp(
    `<([a-zA-Z][a-zA-Z0-9]*)[^>]*data-testid="${PAST_SEARCH_MISS_TESTID}"[^>]*>([\\s\\S]*?)</\\1>`,
  ).exec(html);
  return match ? match[0] : null;
}

function clearToArchive(html: string) {
  return linksIn(html).find(
    (link) =>
      link.url.pathname === "/events/past" &&
      !link.url.searchParams.get("q") &&
      Number(link.url.searchParams.get("page") ?? 1) === 1 &&
      link.label.length > 0,
  );
}

function expectPrivate(response: Response) {
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("cache-control")).not.toContain("public");
}

describe("Kit failed past search stays in the archive", () => {
  it("names the missed query, offers clear-search back to the archive, and pins a testid", async () => {
    const source = archiveReadFixture();
    const response = await siteApp.request(searchPath(MISS_QUERY), {}, source.env);
    expect(response.status).toBe(200);
    expectPrivate(response);
    const body = await response.text();
    expect(eventKeys(body)).toEqual([]);
    expect(body).not.toContain(PAST_EVENTS_OUT_OF_RANGE_TESTID);
    const miss = missBlock(body);
    expect(miss).not.toBeNull();
    expect(miss).toContain(`data-testid="${PAST_SEARCH_MISS_TESTID}"`);
    expect(miss).toContain(MISS_QUERY);
    expect(clearToArchive(miss!)).toBeDefined();
  });

  it("escapes markup in the named miss query instead of rendering it", async () => {
    const source = archiveReadFixture();
    const q = '<img src="x">';
    const response = await siteApp.request(searchPath(q), {}, source.env);
    expect(response.status).toBe(200);
    const miss = missBlock(await response.text());
    expect(miss).not.toBeNull();
    expect(miss).toContain("&lt;img");
    expect(miss).not.toContain("<img");
  });

  it("keeps the hit state unchanged: matching banner, clear link, no miss block", async () => {
    const source = archiveReadFixture();
    const response = await siteApp.request(searchPath(ARCHIVE_QUERY), {}, source.env);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(eventKeys(body)).toEqual(firstMatchKeys);
    expect(body).toContain("Past events matching");
    expect(clearToArchive(body)).toBeDefined();
    expect(body).not.toContain(PAST_SEARCH_MISS_TESTID);
  });

  it("keeps the empty archive unchanged: no miss block on a query-free empty page", async () => {
    const source = archiveReadFixture();
    source.replaceRows([]);
    const response = await siteApp.request("/events/past", {}, source.env);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(PAST_EVENTS_EMPTY_TESTID);
    expect(body).not.toContain(PAST_SEARCH_MISS_TESTID);
  });

  it("keeps the out-of-range state unchanged: no miss block past the last page", async () => {
    const source = archiveReadFixture();
    const response = await siteApp.request(searchPath(ARCHIVE_QUERY, 999), {}, source.env);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(eventKeys(body)).toEqual([]);
    expect(body).toContain(PAST_EVENTS_OUT_OF_RANGE_TESTID);
    expect(body).not.toContain(PAST_SEARCH_MISS_TESTID);
  });
});

describe("Overlong search on the served Kit pages", () => {
  const overlong = (sentinel: string) => sentinel + "x".repeat(256 - sentinel.length);

  it("offers a return to events, keeps 422 + no-store, and never echoes the query", async () => {
    const source = archiveReadFixture();
    const q = overlong("past422probe");
    const response = await siteApp.request(searchPath(q), {}, source.env);
    expect(response.status).toBe(422);
    expectPrivate(response);
    expect(source.statements).toEqual([]);
    const body = await response.text();
    expect(body).toContain(EVENTS_SEARCH_TOO_LONG_COPY);
    expect(body).toContain('href="/events" data-testid="error-events">Back to events</a>');
    expect(body).not.toContain('data-testid="past-events"');
    expect(body).not.toContain("past422probe");
  });

  it("leaves the /events 422 return unchanged", async () => {
    const source = archiveReadFixture();
    const q = overlong("events422probe");
    const response = await siteApp.request(`/events?${new URLSearchParams({ q })}`, {}, source.env);
    expect(response.status).toBe(422);
    expectPrivate(response);
    expect(source.statements).toEqual([]);
    const body = await response.text();
    expect(body).toContain(EVENTS_SEARCH_TOO_LONG_COPY);
    expect(body).toContain('<a href="/events">Back to events</a>');
    expect(body).not.toContain("events422probe");
  });
});
