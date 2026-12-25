import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const island = readFileSync(
  new NodeURL("../public/islands/games-search.js", import.meta.url),
  "utf8",
);
const ORIGIN = "https://next.example.test";
const FORM = ".title-search form";

/** Enough of an element for the island: children, attributes and lookups by a given label. */
class Node {
  childNodes: Node[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: unknown) => void>();
  style: Record<string, string> = {};
  textContent = "";
  className = "";
  focused = false;
  constructor(
    readonly label: string,
    readonly fields: [string, string][] = [],
  ) {}
  append(...nodes: Node[]) {
    this.childNodes.push(...nodes);
  }
  prepend(...nodes: Node[]) {
    this.childNodes.unshift(...nodes);
  }
  replaceChildren(...nodes: Node[]) {
    this.childNodes = nodes;
  }
  querySelectorAll(selector: string) {
    return this.childNodes.filter((child) => child.label === selector);
  }
  closest(selector: string) {
    return this.label === selector ? this : null;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, listener);
  }
  focus() {
    this.focused = true;
  }
}

/** A games page with `count` results. `sheet` stands for the release that rendered it. */
function gamesPage(count: number, sheet = "/theme.css") {
  const main = new Node("main");
  main.append(...Array.from({ length: count }, () => new Node("#results > li")));
  const link = new Node('link[rel="stylesheet"]');
  link.setAttribute("href", sheet);
  return {
    main,
    head: new Node("head"),
    body: new Node("body"),
    getElementById: () => main,
    querySelector: () => main,
    querySelectorAll: (selector: string) => (selector === link.label ? [link] : []),
    importNode: (node: Node) => node,
    createElement: (label: string) => new Node(label),
    listeners: new Map<string, (event: unknown) => void>(),
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, listener);
    },
  };
}
type Page = ReturnType<typeof gamesPage>;
type Answer = { page?: Page; ok?: boolean; redirected?: boolean };

function start(path = "/games", saveData = false) {
  const page = gamesPage(24);
  const windowEvents = new Map<string, () => void>();
  const loads: string[] = [];
  const history = [path];
  const scrolled: number[] = [];
  const reads: { path: string; signal: AbortSignal; answer: (reply: Answer) => void }[] = [];
  const location = Object.assign(new URL(path, ORIGIN), {
    assign: (to: string) => loads.push(to),
    reload: () => loads.push("reload"),
  });
  runInNewContext(island, {
    document: page,
    location,
    navigator: { connection: { saveData } },
    history: {
      pushState(_state: null, _title: string, to: string) {
        history.push(to);
        location.href = new URL(to, ORIGIN).href;
      },
    },
    fetch: (to: string, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        reads.push({
          path: to,
          signal,
          answer: ({ page: body, ok = true, redirected = false }) =>
            resolve({ ok, redirected, text: async () => body }),
        });
      }),
    DOMParser: class {
      parseFromString(body: Page) {
        return body;
      }
    },
    FormData: class {
      constructor(form: Node) {
        Object.assign(this, { form });
      }
      declare form: Node;
      [Symbol.iterator]() {
        return this.form.fields[Symbol.iterator]();
      }
    },
    addEventListener: (type: string, listener: () => void) => windowEvents.set(type, listener),
    scrollTo: (_x: number, y: number) => scrolled.push(y),
    Date,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  const form = (q: string) =>
    new Node(FORM, [
      ["platform", "Mac"],
      ["q", q],
    ]);
  const settled = () => vi.advanceTimersByTimeAsync(0);
  return {
    page,
    reads,
    loads,
    history,
    scrolled,
    settled,
    status: () => page.body.childNodes.at(-1)?.textContent,
    type: (q: string) => page.main.listeners.get("input")?.({ target: form(q) }),
    search(q: string) {
      const event = { target: form(q), defaultPrevented: false, preventDefault: vi.fn() };
      page.main.listeners.get("submit")?.(event);
      return event.preventDefault.mock.calls.length > 0;
    },
    click: (label: string) => page.listeners.get("click")?.({ target: new Node(label) }),
    async back(to: string) {
      location.href = new URL(to, ORIGIN).href;
      windowEvents.get("popstate")?.();
      await settled();
    },
  };
}

const VALE = "/games?platform=Mac&q=Drift+Vale";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("games title search island", () => {
  it("shows the results in the open page, with the other filters and one read", async () => {
    const tab = start();
    expect(tab.search("  Drift Vale ")).toBe(true);
    expect(tab.page.main.getAttribute("aria-busy")).toBe("true");
    const found = gamesPage(3);
    const rows = found.main.childNodes;
    tab.reads[0]!.answer({ page: found });
    await tab.settled();
    expect(tab.reads.map(({ path }) => path)).toEqual([VALE]);
    expect(tab.page.main.childNodes).toEqual(rows);
    expect(tab.history).toEqual(["/games", VALE]);
    expect(tab.page.main.getAttribute("aria-busy")).toBeNull();
    expect(tab.page.main.focused).toBe(true);
    expect(tab.scrolled).toEqual([0]);
    expect(tab.status()).toBe("Showing 3 games");
    expect(tab.loads).toEqual([]);
  });

  it("asks once when typing pauses and uses that answer for the search", async () => {
    const tab = start();
    for (const q of ["D", "Dri", "Drift Vale"]) {
      tab.type(q);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(tab.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await tab.settled();
    expect(tab.history).toEqual(["/games"]);
    tab.search("Drift Vale");
    await tab.settled();
    expect(tab.reads.map(({ path }) => path)).toEqual([VALE]);
    expect(tab.status()).toBe("Showing 1 game");
  });

  it("asks again when the early answer is old, failed or for another title", async () => {
    const tab = start();
    tab.type("Drift Vale");
    await vi.advanceTimersByTimeAsync(300);
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await vi.advanceTimersByTimeAsync(30_000);
    tab.search("Drift Vale");
    expect(tab.reads).toHaveLength(2);
    tab.reads[1]!.answer({ page: gamesPage(2) });
    await tab.settled();
    tab.type("Kestrel");
    await vi.advanceTimersByTimeAsync(300);
    tab.reads[2]!.answer({ ok: false });
    await tab.settled();
    tab.search("Kestrel");
    expect(tab.reads).toHaveLength(4);
    tab.search("Kestrel Run");
    expect(tab.reads[3]!.signal.aborted).toBe(true);
    tab.reads[4]!.answer({ page: gamesPage(1) });
    await tab.settled();
    expect(tab.history.at(-1)).toBe("/games?platform=Mac&q=Kestrel+Run");
    expect(tab.loads).toEqual([]);
  });

  it("reads nothing early when the visitor saves data", async () => {
    const tab = start("/games", true);
    tab.type("Drift Vale");
    await vi.advanceTimersByTimeAsync(1000);
    expect(tab.reads).toHaveLength(0);
  });

  it.each([
    ["an error", { ok: false }],
    ["a redirect", { redirected: true, page: gamesPage(1) }],
    ["a newer release", { page: gamesPage(1, "/theme-2.css") }],
  ])("loads an ordinary page after %s", async (_name, reply) => {
    const tab = start();
    tab.search("Drift Vale");
    tab.reads[0]!.answer(reply);
    await tab.settled();
    expect(tab.loads).toEqual([VALE]);
    expect(tab.history).toEqual(["/games"]);
    expect(tab.page.main.childNodes).toHaveLength(24);
  });

  it("loads an ordinary page when no answer comes in ten seconds", async () => {
    const tab = start();
    tab.search("Drift Vale");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tab.loads).toEqual([VALE]);
  });

  it("leaves a blank search and the filter form to the browser", () => {
    const tab = start();
    expect(tab.search("  ")).toBe(false);
    const event = { target: new Node("form.filters"), preventDefault: vi.fn() };
    tab.page.main.listeners.get("submit")?.(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(tab.reads).toHaveLength(0);
  });

  it("drops a late answer once the visitor follows a link", async () => {
    const tab = start();
    tab.search("Drift Vale");
    tab.click("a[href]");
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await tab.settled();
    expect(tab.history).toEqual(["/games"]);
    expect(tab.page.main.childNodes).toHaveLength(24);
  });

  it("reads the earlier page again on Back and keeps its scroll position", async () => {
    const tab = start();
    tab.search("Drift Vale");
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await tab.settled();
    await tab.back(`${VALE}#sort-and-filter`);
    expect(tab.reads).toHaveLength(1);
    await tab.back("/games");
    expect(tab.reads.at(-1)!.path).toBe("/games");
    // Back moved the address already, so a link here must not strand the old results.
    tab.click("a[href]");
    tab.reads.at(-1)!.answer({ page: gamesPage(24) });
    await tab.settled();
    expect(tab.page.main.childNodes).toHaveLength(24);
    expect(tab.scrolled).toEqual([0]);
    expect(tab.history).toHaveLength(2);
    await tab.back(VALE);
    tab.reads.at(-1)!.answer({ ok: false });
    await tab.settled();
    expect(tab.loads).toEqual(["reload"]);
  });
});
