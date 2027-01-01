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
const TITLE = 'input[name="q"]';

/** Enough of an element for the island: children, attributes and lookups by a given label. */
class Node {
  childNodes: Node[] = [];
  parent: Node | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: unknown) => void>();
  style: Record<string, string> = {};
  textContent = "";
  className = "";
  value = "";
  focused = false;
  constructor(
    readonly label: string,
    readonly fields: [string, string][] = [],
  ) {}
  append(...nodes: Node[]) {
    this.childNodes.push(...nodes);
  }
  prepend(node: Node) {
    this.childNodes.unshift(node);
    node.parent = this;
  }
  get isConnected() {
    return this.parent !== null;
  }
  remove() {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((n) => n !== this);
    this.parent = null;
  }
  replaceChildren(...nodes: Node[]) {
    this.childNodes = nodes;
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string) {
    return this.childNodes.filter((child) => child.label === selector);
  }
  closest(selector: string): Node | null {
    return this.label === selector ? this : (this.parent?.closest(selector) ?? null);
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
function gamesPage(count: number, sheet = "/theme.css", title = "") {
  const main = new Node("main");
  const form = new Node(FORM, [["platform", "Mac"]]);
  form.prepend(Object.assign(new Node(TITLE), { value: title }));
  main.append(form);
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
const partsOf = ({ pathname, search, hash }: URL) => ({ pathname, search, hash });
type Page = ReturnType<typeof gamesPage>;
type Answer = { page?: Page; ok?: boolean; redirected?: boolean };

function start(path = "/games", saveData = false) {
  const page = gamesPage(24);
  const windowEvents = new Map<string, () => void>();
  const announce = (type: string) => windowEvents.get(type)?.();
  const loads: string[] = [];
  const history = [path];
  const scrolled: number[] = [];
  const reads: {
    path: string;
    signal: AbortSignal;
    answer: (reply: Answer) => void;
    cut: () => void;
  }[] = [];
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
          cut: () => reject(new TypeError("Load failed")),
          answer: ({ page: body, ok = true, redirected = false }) =>
            resolve({ ok, redirected, text: async () => body }),
        });
      }),
    DOMParser: class {
      parseFromString(body: Page | "") {
        return body || { querySelector: () => null };
      }
    },
    FormData: class {
      constructor(form: Node) {
        Object.assign(this, { form });
      }
      declare form: Node;
      *[Symbol.iterator](): Generator<[string, string]> {
        yield* this.form.fields;
        yield ["q", this.form.querySelector(TITLE)!.value];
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
  const form = () => page.main.querySelector(FORM)!;
  const title = () => form().querySelector(TITLE)!;
  const settled = () => vi.advanceTimersByTimeAsync(0);
  return {
    page,
    reads,
    loads,
    history,
    scrolled,
    settled,
    announce,
    status: () => page.body.childNodes.at(-1)?.textContent,
    /** Where the visible notice leads, or null without one. */
    offered: () => page.main.querySelector("p")?.childNodes.at(-1)?.getAttribute("href") ?? null,
    title,
    type(q: string) {
      const input = title();
      input.value = q;
      page.main.listeners.get("input")?.({ target: input });
    },
    search(q?: string) {
      if (q !== undefined) title().value = q;
      const event = { target: form(), defaultPrevented: false, preventDefault: vi.fn() };
      page.main.listeners.get("submit")?.(event);
      return event.preventDefault.mock.calls.length > 0;
    },
    click: (to = "/about") =>
      page.listeners.get("click")?.({
        target: Object.assign(new Node("a[href]"), partsOf(new URL(to, location.href))),
      }),
    async back(to: string) {
      location.href = new URL(to, ORIGIN).href;
      announce("popstate");
      await settled();
    },
  };
}

type Tab = ReturnType<typeof start>;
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

  it.each([false, true])(
    "keeps a revised title when its previous search is still loading (Save-Data: %s)",
    async (saveData) => {
      const tab = start("/games", saveData);
      tab.search("Drift Vale");
      const input = tab.title();
      tab.reads[0]!.answer({ page: gamesPage(1, "/theme.css", "Drift Vale") });
      tab.type("Kestrel");
      await tab.settled();
      expect(tab.title().value).toBe("Kestrel");
      expect(tab.title()).toBe(input);
      expect(tab.history).toEqual(["/games"]);
      expect(tab.page.main.childNodes).toHaveLength(25);
      expect(tab.page.main.focused).toBe(false);
      expect(tab.page.main.getAttribute("aria-busy")).toBeNull();
      expect(tab.reads[0]!.signal.aborted).toBe(true);

      const revised = "/games?platform=Mac&q=Kestrel";
      await vi.advanceTimersByTimeAsync(300);
      expect(tab.reads.map(({ path }) => path)).toEqual(saveData ? [VALE] : [VALE, revised]);
      tab.search();
      expect(tab.reads.map(({ path }) => path)).toEqual([VALE, revised]);
      tab.reads[1]!.answer({ page: gamesPage(2) });
      await tab.settled();
      expect(tab.history).toEqual(["/games", revised]);
      expect(tab.status()).toBe("Showing 2 games");
      expect(tab.loads).toEqual([]);
    },
  );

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
    expect(tab.page.main.childNodes).toHaveLength(25);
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
    tab.click();
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await tab.settled();
    expect(tab.history).toEqual(["/games"]);
    expect(tab.page.main.childNodes).toHaveLength(25);
  });

  it("finishes the search when the visitor jumps within the page", async () => {
    const tab = start(VALE);
    tab.search("Kestrel");
    tab.click("#sort-and-filter");
    await tab.back(`${VALE}#sort-and-filter`);
    tab.reads[0]!.answer({ page: gamesPage(1) });
    await tab.settled();
    expect(tab.history.at(-1)).toBe("/games?platform=Mac&q=Kestrel");
    // Chromium can report the jump only after the results are in.
    tab.announce("popstate");
    expect(tab.status()).toBe("Showing 1 game");
  });

  // Firefox and Safari cancel reads as soon as the visitor starts to leave. Safari on iPhone
  // never sends beforeunload, so nothing else says that this is why the read failed.
  describe.each([
    ["a search", VALE, async (tab: Tab) => void tab.search("Drift Vale")],
    ["Back", "/games", async (tab: Tab) => void (await tab.back("/games"))],
  ])("when a read for %s is cut off", (_name, path, begin) => {
    async function cutOff(leaving: (tab: Tab) => void) {
      const tab = start(path === VALE ? "/games" : VALE);
      await begin(tab);
      const entries = tab.history.length;
      tab.reads[0]!.cut();
      await tab.settled();
      leaving(tab);
      expect(tab.offered()).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tab.loads).toEqual([]);
      expect(tab.history).toHaveLength(entries);
      expect(tab.reads).toHaveLength(1);
      return tab;
    }

    it("never loads a page over the one the visitor asked for", async () => {
      const tab = await cutOff(() => {});
      expect(tab.offered()).toBe(path);
      expect(tab.page.main.childNodes).toHaveLength(26);
      expect(tab.page.main.getAttribute("aria-busy")).toBeNull();
      tab.search("Kestrel");
      expect(tab.offered()).toBeNull();
      tab.reads[1]!.answer({ page: gamesPage(1) });
      await tab.settled();
      expect(tab.status()).toBe("Showing 1 game");
    });

    it.each([
      ["beforeunload", (tab: Tab) => tab.announce("beforeunload")],
      ["a followed link", (tab: Tab) => tab.click()],
    ])("shows nothing more after %s", async (_event, leaving) => {
      expect((await cutOff(leaving)).offered()).toBeNull();
    });
  });

  it("does not reload over the page a visitor leaves for while Back fails", async () => {
    const tab = start(VALE);
    await tab.back("/games");
    tab.announce("beforeunload");
    tab.reads[0]!.answer({ ok: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tab.loads).toEqual([]);
  });

  it("reads the page again when the browser brings it back before its Back had loaded", async () => {
    const tab = start(VALE);
    tab.announce("pageshow");
    expect(tab.reads).toHaveLength(0);
    await tab.back("/games");
    tab.announce("pagehide");
    tab.announce("pageshow");
    tab.reads[1]!.answer({ page: gamesPage(24) });
    await tab.settled();
    expect(tab.status()).toBe("Showing 24 games");
  });

  it.each([
    ["no match", "No games match your search.", "No games match your search."],
    ["no reason given by the search form", undefined, "No games shown."],
  ])("announces an empty page with %s", async (_name, text, status) => {
    const tab = start();
    tab.search("Drift Vale");
    const empty = gamesPage(0);
    if (text) empty.main.append(Object.assign(new Node(".title-search p"), { textContent: text }));
    tab.reads[0]!.answer({ page: empty });
    await tab.settled();
    expect(tab.status()).toBe(status);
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
    tab.click();
    tab.reads.at(-1)!.answer({ page: gamesPage(24) });
    await tab.settled();
    expect(tab.page.main.childNodes).toHaveLength(25);
    expect(tab.scrolled).toEqual([0]);
    expect(tab.history).toHaveLength(2);
    await tab.back(VALE);
    tab.reads.at(-1)!.answer({ ok: false });
    await tab.settled();
    expect(tab.loads).toEqual(["reload"]);
  });
});
