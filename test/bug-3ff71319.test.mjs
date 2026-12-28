import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import { GAME_ORIGIN } from "./helpers/calendar-game-recovery";
import { navigationRouteFixture } from "./helpers/calendar-navigation-acceptance";
import {
  attribute,
  document as parse,
  elements,
  tag,
  testId,
  text,
} from "./helpers/schedule-search-context-acceptance";

const script = readFileSync(
  new URL("../public/islands/events-calendar.js", import.meta.url),
  "utf8",
);
const december = "/events?game=Chess&view=calendar&month=2026-12";

beforeAll(() => {
  vi.useFakeTimers({
    now: new Date("2026-12-01T12:00:00Z"),
    toFake: ["Date", "setTimeout", "clearTimeout"],
  });
  return () => vi.useRealTimers();
});

// Give the shipped island DOM operations on the actual Kit document and fragments.
class DOMParser {
  parseFromString(html) {
    const page = parse(html);
    page.importNode = (node) => node;
    for (const node of [page, ...elements(page, () => true)]) {
      const attrs = new Map(node.attrs?.map(({ name, value }) => [name, value]));
      const listeners = new Map();
      Object.assign(node, {
        dataset: {},
        hidden: attrs.has("hidden"),
        href: attrs.get("href"),
        value: attrs.get("value") ?? "",
        textContent: text(node),
        getAttribute: (name) => attrs.get(name) ?? null,
        hasAttribute: (name) => attrs.has(name),
        setAttribute: (name, value) => attrs.set(name, value),
        removeAttribute: (name) => attrs.delete(name),
        addEventListener: (type, handler) => listeners.set(type, handler),
        fire: (type, target = node) =>
          listeners.get(type)?.({ target, button: 0, preventDefault() {} }),
        contains: (child) => elements(node, (el) => el === child).length > 0,
        closest(selector) {
          for (let el = node; el; el = el.parentNode) {
            if (el.tagName === selector || (selector === "[hidden]" && el.hidden)) return el;
          }
          return null;
        },
        replaceChildren(...children) {
          node.childNodes = children;
          for (const child of children) child.parentNode = node;
        },
        querySelectorAll(selector) {
          if (selector === ".schedule-heading a") {
            return tag(
              elements(node, (el) => attribute(el, "class") === "schedule-heading")[0],
              "a",
            );
          }
          if (selector.startsWith("header ")) return testId(tag(node, "header")[0], "signin");
          const match = /^(\w*)\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
          if (!match) return tag(node, selector);
          const [, name, key, value] = match;
          return elements(
            node,
            (el) =>
              (!name || el.tagName === name) &&
              (value === undefined
                ? attribute(el, key) !== undefined
                : attribute(el, key) === value),
          );
        },
        querySelector: (selector) => node.querySelectorAll(selector)[0] ?? null,
      });
      for (const [name, value] of attrs) {
        if (name.startsWith("data-")) {
          node.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
        }
      }
      if (node.tagName === "select") {
        node.options = tag(node, "option");
        node.value = attribute(node.querySelector("[selected]"), "value");
      }
    }
    return page;
  }
}

function visibleGrid(page) {
  const [content] = testId(page, "events-content");
  const day = testId(content, "calendar-day").find((cell) =>
    attribute(cell, "data-date").endsWith("-24"),
  );
  expect(day.closest("[hidden]")).toBeNull();
  return { month: text(testId(content, "calendar-month")[0]), date: attribute(day, "data-date") };
}

async function backToDecember(submit) {
  __resetAnonEventCacheForTests();
  const fixture = navigationRouteFixture();
  async function loadPage(path) {
    const response = await fixture.request(path);
    expect(response.status).toBe(200);
    return new DOMParser().parseFromString(await response.text());
  }
  const page = await loadPage(december);
  const [root] = testId(page, "events-calendar");
  const [game] = testId(root, "events-game-filter");
  const form = game.closest("form");
  const location = new URL(december, GAME_ORIGIN);
  location.assign = vi.fn();
  location.reload = () => location.assign(location.href);
  let previous;
  const history = {
    pushState(_state, _title, path) {
      previous = location.href;
      location.href = new URL(path, location.href).href;
    },
  };
  const window = Object.assign(new EventTarget(), { location, history });
  const pending = [];
  runInNewContext(script, {
    TextDecoder,
    document: page,
    window,
    DOMParser,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch(path, { signal, headers }) {
      const { promise, resolve, reject } = Promise.withResolvers();
      signal.addEventListener("abort", () => reject(signal.reason));
      pending.push({ path, headers, resolve });
      return promise;
    },
  });
  async function respond() {
    const { path, headers, resolve } = pending.shift();
    expect(headers["x-two-island"]).toBe("events-calendar");
    const response = await fixture.request(path, true);
    expect(response.status).toBe(200);
    resolve(response);
    await setImmediate();
  }

  expect(visibleGrid(page)).toEqual({ month: "December 2026", date: "2026-12-24" });
  const next = tag(root, "a").find((a) => attribute(a, "aria-label") === "Next month");
  root.fire("click", next);
  await respond();
  expect(new URL(location.href).searchParams.get("month")).toBe("2027-01");
  expect(visibleGrid(page)).toEqual({ month: "January 2027", date: "2027-01-24" });

  expect(game.value).toBe("Chess");
  expect(location.assign).not.toHaveBeenCalled();
  location.href = previous;
  window.dispatchEvent(new Event("popstate"));
  expect(pending[0].path).toBe(december);
  function choose(value) {
    expect(game.closest("[hidden]")).toBeNull();
    expect(game.hasAttribute("disabled")).toBe(false);
    expect(game.options.map((option) => option.value)).toContain(value);
    game.value = value;
    game.fire("input");
    game.fire("change");
  }
  choose("Go");
  if (submit) {
    const button = form.querySelector('button[type="submit"]');
    expect(button.closest("[hidden]")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    form.fire("submit");
    expect(pending[1].path).toBe("/events?game=Go");
    await setImmediate();
  }
  choose("Chess");
  while (pending.length) await respond();
  await vi.runAllTimersAsync();
  expect(location.href).toBe(GAME_ORIGIN + december);
  if (location.assign.mock.calls.length) {
    expect(submit).toBe(true);
    const [target] = location.assign.mock.lastCall;
    expect(new URL(target, location.href).href).toBe(location.href);
    return visibleGrid(await loadPage(target));
  }
  return visibleGrid(page);
}

it("control: Back restores December when the game choice changes without submitting", async () => {
  expect(await backToDecember(false)).toEqual({ month: "December 2026", date: "2026-12-24" });
});

describe("submitting a game search while Back is loading", () => {
  let grid;
  // Keep setup and navigation errors outside the expected failure.
  beforeAll(async () => {
    grid = await backToDecember(true);
  });

  it("bug 3ff71319: cancelling the search restores December's grid at December's URL", () => {
    expect(grid).toEqual({ month: "December 2026", date: "2026-12-24" });
  });
});
