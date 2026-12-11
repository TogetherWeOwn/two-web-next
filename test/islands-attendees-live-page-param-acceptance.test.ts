import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parseAttendeePageParam } from "../src/events/reads";

const EVENT_KEY = "evt-1";
const PAGE_ONE_URL = `/e/${EVENT_KEY}`;

const SOURCES = [
  { label: "assets source", rel: "../assets/islands/attendees-live.js" },
  { label: "built public copy", rel: "../public/islands/attendees-live.js" },
] as const;

class StubElement {
  private attributes = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(initial)) this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
}

type Search = string | "unreadable";

function locationFor(search: Search) {
  const location: Record<string, unknown> = {
    pathname: PAGE_ONE_URL,
    href: `https://example.test${PAGE_ONE_URL}`,
  };
  if (search === "unreadable") {
    Object.defineProperty(location, "search", {
      get() {
        throw new Error("search is unreadable");
      },
    });
  } else {
    location.search = search;
  }
  return location;
}

function browser(source: string, filename: string, search: Search) {
  const requests: { url: string; init: unknown }[] = [];
  const listeners: ((event: { detail: { eventKey: string } }) => void)[] = [];
  const mount = new StubElement({ "data-event-key": EVENT_KEY });
  const timers = new Map<number, () => void>();
  let nextTimer = 0;

  runInContext(
    source,
    createContext({
      AbortController,
      URLSearchParams,
      setTimeout: (fn: () => void) => {
        const id = ++nextTimer;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      location: locationFor(search),
      document: {
        documentElement: new StubElement(),
        body: null,
        activeElement: null,
        addEventListener(
          type: string,
          listener: (event: { detail: { eventKey: string } }) => void,
        ) {
          expect(type).toBe("going-count-updated");
          listeners.push(listener);
        },
        querySelector(selector: string) {
          return selector === '[data-island="rsvp-button"]' ? mount : null;
        },
      },
      fetch(url: string, init: unknown) {
        requests.push({ url, init });
        return new Promise(() => {});
      },
    }),
    { filename },
  );

  return {
    requests,
    broadcast() {
      expect(listeners).toHaveLength(1);
      for (const listener of listeners) listener({ detail: { eventKey: EVENT_KEY } });
    },
  };
}

function refreshedUrl(source: string, filename: string, search: Search): string {
  const b = browser(source, filename, search);
  expect(b.requests, "mounting alone must not fetch").toHaveLength(0);
  b.broadcast();
  expect(b.requests, "one fragment fetch per answered broadcast").toHaveLength(1);
  return b.requests[0]!.url;
}

const SERVER_PAGE_ONE_RAW = ["2x", "2.9", "02", "9007199254740993", "90071992547411"];

describe.each(SOURCES)("attendees-live ?attendees= parsing ($label)", ({ rel }) => {
  const source = readFileSync(new NodeURL(rel, import.meta.url), "utf8");
  const filename = rel.replace(/^\.\.\//, "");

  it.each(SERVER_PAGE_ONE_RAW)(
    "refreshes page one for ?attendees=%s, matching the server fallback",
    (raw) => {
      expect(parseAttendeePageParam(raw), "server truth for this raw value").toBe(1);
      expect(refreshedUrl(source, filename, `?attendees=${raw}`)).toBe(PAGE_ONE_URL);
    },
  );

  it("still refreshes page 3 for plain ?attendees=3", () => {
    expect(parseAttendeePageParam("3")).toBe(3);
    expect(refreshedUrl(source, filename, "?attendees=3")).toBe(`${PAGE_ONE_URL}?attendees=3`);
  });

  it("keeps the page-one refresh for explicit ?attendees=1", () => {
    expect(parseAttendeePageParam("1")).toBe(1);
    expect(refreshedUrl(source, filename, "?attendees=1")).toBe(PAGE_ONE_URL);
  });

  it.each(["", "?other=2"])("keeps the page-one refresh when search is %j", (search) => {
    expect(parseAttendeePageParam(new URLSearchParams(search).get("attendees"))).toBe(1);
    expect(refreshedUrl(source, filename, search)).toBe(PAGE_ONE_URL);
  });

  it("keeps the page-one refresh when the query is unreadable", () => {
    expect(refreshedUrl(source, filename, "unreadable")).toBe(PAGE_ONE_URL);
  });
});
