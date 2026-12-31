import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { beforeAll, expect, it } from "vitest";
import {
  ARCHIVE_ORIGIN,
  archiveReadFixture,
  archiveRow,
} from "./helpers/past-archive-search-acceptance";
import {
  attribute,
  document as parse,
  elements,
  tag,
  text,
} from "./helpers/schedule-search-context-acceptance";
import { siteApp } from "./helpers/site-app";

const binder = readFileSync(new URL("../public/islands/past-events.js", import.meta.url), "utf8");
const first = "/events/past";
const second = "/events/past?page=2";

// Give the server-rendered archive the DOM operations used by the shipped island.
function archiveDocument(html) {
  const document = parse(html);
  const methods = {
    querySelectorAll(selector) {
      const [, name, attr, value] = selector.match(/^(\w+)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/);
      return elements(
        this,
        (node) =>
          (!name || node.tagName === name) &&
          (!attr ||
            (value === undefined
              ? attribute(node, attr) !== undefined
              : attribute(node, attr) === value)),
      );
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0];
    },
    contains(other) {
      return elements(this, (node) => node === other).length > 0;
    },
    getAttribute(key) {
      return attribute(this, key);
    },
    replaceChildren(...children) {
      this.childNodes = children;
    },
    addEventListener(type, listener) {
      this[type] = listener;
    },
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    importNode(node) {
      return node;
    },
  };
  Object.assign(document, methods);
  for (const node of elements(document, () => true)) Object.assign(node, methods);
  const root = document.querySelector('[data-island="past-events"]');
  root.dataset = {
    page: attribute(root, "data-page"),
    totalPages: attribute(root, "data-total-pages"),
    query: attribute(root, "data-query"),
    loadError: attribute(root, "data-load-error"),
  };
  return document;
}

async function backThenForward(clickNewer) {
  const archive = archiveReadFixture();
  archive.replaceRows(
    Array.from({ length: 21 }, (_, i) => archiveRow(21 - i, { title: `Game ${21 - i}` })),
  );
  const initial = await siteApp.request(first, {}, archive.env);
  expect(initial.status).toBe(200);
  const document = archiveDocument(await initial.text());
  expect(document.querySelector('script[src="/islands/past-events.js"]')).toBeDefined();
  const root = document.querySelector('[data-island="past-events"]');
  const location = new URL(first, ARCHIVE_ORIGIN);
  const pushes = [];
  const window = {
    location,
    history: {
      pushState(_state, _title, path) {
        pushes.push(path);
        location.href = new URL(path, location).href;
      },
    },
    addEventListener(type, listener) {
      this[type] = listener;
    },
  };
  const pending = [];
  runInNewContext(binder, {
    document,
    window,
    URL,
    AbortController,
    TextDecoder,
    DOMParser: class {
      parseFromString(html) {
        return archiveDocument(html);
      }
    },
    fetch: (path, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
        pending.push({ path, init, resolve });
      }),
  });

  async function finishReads() {
    for (const { path, init, resolve } of pending.splice(0)) {
      if (init.signal.aborted) continue;
      const response = await siteApp.request(path, init, archive.env);
      expect(response.status).toBe(200);
      resolve(response);
    }
    await setImmediate();
  }
  function click(label) {
    const link = root.querySelectorAll("a[data-archive-page]").find((node) => text(node) === label);
    link.href = new URL(attribute(link, "href"), location).href;
    link.hasAttribute = (key) => attribute(link, key) !== undefined;
    link.closest = () => link;
    let prevented = false;
    root.click({
      button: 0,
      target: link,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
  }
  function visit(path) {
    location.href = new URL(path, location).href;
    window.popstate();
  }

  click("Older");
  await finishReads();
  expect(pushes).toEqual([second]);
  const list = root.querySelector("[data-archive-list]");
  const firstTitle = () => text(tag(list, "h2")[0]).trim();
  expect(firstTitle()).toBe("Game 1");

  // Keep the reads pending across separate navigation events.
  visit(first);
  await setImmediate();
  if (clickNewer) {
    click("Newer");
    await setImmediate();
  }
  expect(pushes).toEqual([second]);
  visit(pushes[0]);
  await finishReads();
  expect(root.querySelector("[data-archive-feedback]").textContent).toBe("");
  return { title: firstTitle(), address: location.pathname + location.search, pushes };
}

const restored = { title: "Game 1", address: second, pushes: [second] };

// Keep setup and navigation errors outside the expected failure.
let direct;
let afterNewer;
beforeAll(async () => {
  direct = await backThenForward(false);
  afterNewer = await backThenForward(true);
});

it("Forward restores page two without adding history while Back is still loading", () => {
  expect(direct).toEqual(restored);
});

it("bug 470bf6ec: Forward keeps page two without adding history after clicking Newer during Back", () => {
  expect(afterNewer).toEqual(restored);
});
