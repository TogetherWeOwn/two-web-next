import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const island = readFileSync(
  new NodeURL("../public/islands/deals-filter.js", import.meta.url),
  "utf8",
);
const ORIGIN = "https://next.example.test";

class Style {
  opacity = "";
  minHeight = "";
  set cssText(_text: "") {
    this.opacity = this.minHeight = "";
  }
}

/** Enough of an element for the island: children, attributes and one level of lookups. */
class Node {
  childNodes: Node[] = [];
  attributes = new Map<string, string>();
  style = new Style();
  private text = "";
  get textContent() {
    return this.text;
  }
  set textContent(value: string) {
    this.text = value;
    this.replaceChildren();
  }
  className = "";
  tabIndex = 0;
  focused = false;
  parent: Node | null = null;
  listeners = new Map<string, (event: unknown) => void>();
  constructor(
    readonly name: string,
    public href = "",
  ) {}
  append(...nodes: Node[]) {
    for (const node of nodes) node.parent = this;
    this.childNodes.push(...nodes);
  }
  prepend(...nodes: Node[]) {
    for (const node of nodes) node.parent = this;
    this.childNodes.unshift(...nodes);
  }
  remove() {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((n) => n !== this);
  }
  scrollIntoView() {}
  /** Whether the page was measured since room was made in it. */
  measured = false;
  getBoundingClientRect() {
    this.measured = this.style.minHeight !== "";
  }
  replaceChildren(...nodes: Node[]) {
    this.childNodes = nodes;
  }
  contains(node: Node | null): boolean {
    return this === node || this.childNodes.some((child) => child.contains(node));
  }
  querySelector(selector: string) {
    return this.childNodes.find((child) => child.name === selector) ?? null;
  }
  querySelectorAll(selector: string) {
    return this.childNodes.filter((child) => child.name === selector);
  }
  getAttribute(name: string) {
    return name === "href" ? this.href || null : (this.attributes.get(name) ?? null);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  closest(selector: string): Node | null {
    return selector === "a[href]" && this.href ? this : null;
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, listener);
  }
  focus() {
    this.focused = true;
  }
}

/**
 * A deals page whose main holds a heading, the notice when sponsored, and links.
 * fresh is how many seconds the server says its offers stay valid.
 */
function dealsPage(
  title: string,
  sponsored: boolean,
  links: string[] = [],
  fresh: string | null = "60",
) {
  const main = new Node("main");
  main.append(new Node("h1"));
  main.childNodes[0]!.textContent = title;
  if (sponsored) main.append(new Node("disclosure"));
  main.append(...links.map((href) => new Node("link", href)));
  const page = {
    head: new Node("head"),
    body: new Node("body"),
    activeElement: null,
    getElementById: () => main,
    querySelector: (selector: string) =>
      selector.startsWith("script") ? fresh && { getAttribute: () => fresh } : main.childNodes[0],
    querySelectorAll: () => [],
    importNode: (node: Node) => node,
    createElement: (name: string) => new Node(name),
    cloneNode: () => {
      const copy = dealsPage(title, sponsored, links, fresh);
      return copy.page;
    },
    hidden: false,
    readyState: "complete" as "interactive" | "complete",
    listeners: new Map<string, (event: unknown) => void>(),
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, listener);
    },
  };
  return { page, main };
}

function start(
  path: string,
  links: string[],
  fresh: string | null = "60",
  age = 0,
  initialState: unknown = null,
  initialTitle = "Start",
  initialReadyState: "interactive" | "complete" = "complete",
) {
  const { page, main } = dealsPage(initialTitle, true, links, fresh);
  page.readyState = initialReadyState;
  type Entry = { path: string; y: number; state: unknown };
  const entries: Entry[] = [{ path, y: 0, state: initialState }];
  let at = 0;
  // The wall clock can be changed by the device; the page clock only runs forward, and
  // may stop while the device sleeps.
  let wall = 1_800_000_000_000;
  let run = age * 1000;
  const timeOrigin = wall - run;
  const heard = new Map<string, () => void>();
  const once = new Set<string>();
  const frames: (() => void)[] = [];
  const title = () => main.querySelector("h1")!.textContent;
  // How far down each page goes. The browser keeps the scroll within it.
  const depth = () => (main.style.minHeight ? 1e6 : title() === "Long" ? 5000 : 900);
  let scrolled = 0;
  const jumped: number[] = [];
  const scroll = {
    get y() {
      return (scrolled = Math.min(scrolled, depth()));
    },
    to: (_x: number, y: number) => {
      scrolled = Math.min(y, depth());
    },
  };
  const location = Object.assign(new URL(path, ORIGIN), {
    assign: (to: string) => assigned.push(to),
    reload: () => assigned.push("reload"),
  });
  const assigned: string[] = [];
  const pushed: string[] = [];
  /** How many reads had started each time the script stopped the browser's own loading. */
  const stopped: number[] = [];
  const reads: {
    path: string;
    answer: (body: ReturnType<typeof dealsPage> | null) => void;
    /** No answer: the connection dropped, or the browser cancelled the read. */
    lose: () => void;
  }[] = [];
  runInNewContext(island, {
    document: page,
    location,
    history: {
      get state() {
        return entries[at]!.state;
      },
      pushState(state: unknown, _title: string, to: string) {
        entries[at]!.y = scroll.y;
        entries.splice(at + 1);
        entries.push({ path: to, y: 0, state });
        at = entries.length - 1;
        pushed.push(to);
        location.href = new URL(to, ORIGIN).href;
      },
      replaceState(state: unknown, _title: string, to?: string) {
        entries[at]!.state = state;
        if (to !== undefined) {
          entries[at]!.path = to;
          location.href = new URL(to, ORIGIN).href;
        }
      },
    },
    fetch: (to: string, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        reads.push({
          path: to,
          lose: () => reject(new TypeError("Load failed")),
          answer: (body) =>
            resolve({ ok: body !== null, redirected: false, text: async () => body }),
        });
      }),
    DOMParser: class {
      parseFromString(body: ReturnType<typeof dealsPage>) {
        return body.page;
      }
    },
    URL,
    URLSearchParams,
    FormData: class extends URLSearchParams {
      constructor(form: { fields: string }) {
        super(form.fields);
      }
    },
    AbortController,
    Date: { now: () => wall },
    performance: { now: () => run, timeOrigin },
    setTimeout,
    clearTimeout,
    scrollTo: (_x: number, y: number) => {
      jumped.push(y);
      scroll.to(_x, y);
    },
    get scrollY() {
      return scroll.y;
    },
    requestAnimationFrame: (frame: () => void) => frames.push(frame),
    stop: () => stopped.push(reads.length),
    addEventListener: (type: string, listener: () => void, options?: { once?: boolean }) => {
      heard.set(type, listener);
      if (options?.once) once.add(type);
      else once.delete(type);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (heard.get(type) === listener) {
        heard.delete(type);
        once.delete(type);
      }
    },
  });
  const wait = (seconds: number) => {
    wall += seconds * 1000;
    run += seconds * 1000;
  };
  const setClock = (seconds: number) => {
    wall += seconds * 1000;
  };
  const frame = () => {
    for (const run of frames.splice(0)) run();
  };
  /** Back or Forward. The browser puts the scroll back after popstate, in the same frame. */
  const back = (to: string, y = 0, painted = true) => {
    entries[at]!.y = scroll.y;
    entries.push({ path: to, y, state: null });
    at = entries.length - 1;
    location.href = new URL(to, ORIGIN).href;
    main.measured = false;
    heard.get("popstate")!();
    // Firefox keeps to the height it last measured.
    scroll.to(0, main.style.minHeight && !main.measured ? Math.min(y, 900) : y);
    if (painted) frame();
  };
  /** Back or Forward across recorded history entries, saving the scroll of the entry left. */
  const step = (delta: number, painted = true) => {
    entries[at]!.y = scroll.y;
    at += delta;
    const next = entries[at]!;
    location.href = new URL(next.path, ORIGIN).href;
    main.measured = false;
    heard.get("popstate")!();
    scroll.to(0, main.style.minHeight && !main.measured ? Math.min(next.y, 900) : next.y);
    if (painted) frame();
  };
  /** Back to another page, Reload or a new address. */
  const leave = () => heard.get("beforeunload")?.();
  const retry = () => main.childNodes.find((node) => node.className === "notice")?.childNodes[0];
  const click = (to: string | Node) => {
    let prevented = false;
    page.listeners.get("click")!({
      target: typeof to === "string" ? main.childNodes.find((node) => node.href === to) : to,
      button: 0,
      preventDefault: () => {
        prevented = true;
      },
    });
    return prevented;
  };
  /** Sends the price form. */
  const submit = (fields: string) =>
    main.listeners.get("submit")!({
      target: { fields },
      submitter: new Node("button"),
      preventDefault() {},
    });
  /** Hides or shows the tab. A frozen or restored page reports the same change when it returns. */
  const setHidden = (hidden: boolean) => {
    page.hidden = hidden;
    page.listeners.get("visibilitychange")?.({});
  };
  const has = (name: string) => main.childNodes.some((node) => node.name === name);
  const clocks = { wait, setClock };
  const exits = {
    leave,
    hearsLeaving: () => heard.has("beforeunload"),
    hearsLoad: () => heard.has("load"),
    finishLoad: (painted = true) => {
      page.readyState = "complete";
      const fn = heard.get("load");
      if (fn) {
        if (once.has("load")) {
          heard.delete("load");
          once.delete("load");
        }
        fn();
      }
      if (painted) frame();
    },
  };
  return {
    main,
    click,
    submit,
    has,
    pushed,
    assigned,
    stopped,
    reads,
    title,
    back,
    step,
    frame,
    scroll,
    jumped,
    setHidden,
    retry,
    ...exits,
    ...clocks,
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const HUMBLE = "/deals?store=humble";
const FREE = "/deals?price=free";
const LOW = "/deals?price=low";
const ALL = "/deals?price=";

describe("deals filter island", () => {
  it("keeps the affiliate notice when both views have sponsored offers", async () => {
    const view = start(LOW, [HUMBLE]);
    expect(view.click(HUMBLE)).toBe(true);
    // Every address it creates loads the script again after a reload.
    expect(view.reads[0]!.path).toBe(`${HUMBLE}&price=`);
    view.reads[0]!.answer(dealsPage("Humble", true, [LOW]));
    await settled();
    expect([view.title(), view.has("disclosure"), view.pushed]).toEqual([
      "Humble",
      true,
      [`${HUMBLE}&price=`],
    ]);
    view.click(LOW);
    expect([view.title(), view.has("disclosure"), view.reads.length]).toEqual(["Start", true, 1]);
  });

  it("ignores an answer that a later filter replaced", async () => {
    const view = start(LOW, [FREE, HUMBLE]);
    view.click(FREE);
    view.click(HUMBLE);
    view.reads[1]!.answer(dealsPage("Humble", true));
    await settled();
    view.reads[0]!.answer(dealsPage("Free", false));
    await settled();
    expect([view.title(), view.has("disclosure"), view.pushed.length]).toEqual(["Humble", true, 1]);
  });

  it("reads a fetched view again once its earliest offer has expired", async () => {
    const view = start(FREE, [LOW]);
    view.click(LOW);
    view.reads[0]!.answer(dealsPage("Low", true, [FREE], "5"));
    await settled();
    view.click(FREE);
    view.wait(4);
    view.click(LOW);
    expect([view.title(), view.has("disclosure"), view.reads.length]).toEqual(["Low", true, 1]);
    view.click(FREE);
    view.wait(2);
    view.click(LOW);
    expect(view.reads.length).toBe(2);
    view.reads[1]!.answer(dealsPage("No deals", false));
    await settled();
    expect([view.title(), view.has("disclosure")]).toEqual(["No deals", false]);
  });

  it("counts the time an answer took against its offers", async () => {
    const view = start(FREE, [LOW]);
    view.click(LOW);
    view.wait(4);
    view.reads[0]!.answer(dealsPage("Low", true, [FREE], "5"));
    await settled();
    view.click(FREE);
    view.wait(2);
    view.click(LOW);
    expect(view.reads.length).toBe(2);
  });

  it.each([
    ["has expired", "5", 0, 6],
    ["was already old when the script ran", "5", 4, 2],
    ["does not say how long it is valid", null, 0, 0],
    ["says something unreadable", "soon", 0, 0],
    ["was valid for no time", "0", 0, 0],
  ])("reads the first view again when it %s", async (_name, fresh, age, seconds) => {
    const view = start(LOW, [FREE], fresh, age);
    view.click(FREE);
    view.reads[0]!.answer(dealsPage("Free", false, [LOW]));
    await settled();
    view.wait(seconds);
    view.click(LOW);
    expect(view.reads.map((read) => read.path)).toEqual([FREE, LOW]);
  });

  it("reads again on Back and Forward to an expired view, and reuses a valid one", async () => {
    const view = start(FREE, [LOW]);
    view.click(LOW);
    view.reads[0]!.answer(dealsPage("Low", true, [FREE], "5"));
    await settled();
    view.back(FREE);
    view.back(LOW);
    expect([view.title(), view.reads.length]).toEqual(["Low", 1]);
    view.back(FREE);
    view.wait(6);
    view.back(LOW);
    expect(view.reads.length).toBe(2);
    view.reads[1]!.answer(dealsPage("No deals", false, [FREE]));
    await settled();
    expect([view.title(), view.pushed.length]).toEqual(["No deals", 1]);
  });

  const visits = {
    "first view, by click": { from: LOW, visit: "click" },
    "first view, by Back": { from: LOW, visit: "back" },
    "fetched view, by click": { from: FREE, visit: "click" },
    "fetched view, by Forward": { from: FREE, visit: "back" },
  } as const;

  /** Shows LOW, whose offers stay valid for 10 seconds, then moves on to FREE. */
  async function seenLow(from: string) {
    const view = start(from, [LOW, FREE], from === LOW ? "10" : "60");
    if (from !== LOW) {
      view.click(LOW);
      view.reads[0]!.answer(dealsPage("Low", true, [LOW, FREE], "10"));
      await settled();
    }
    view.click(FREE);
    if (from === LOW) {
      view.reads[0]!.answer(dealsPage("Free", false, [LOW, FREE]));
      await settled();
    }
    return view;
  }

  describe.each(Object.entries(visits))("%s", (_name, { from, visit }) => {
    it.each([
      ["the clock is set back by less than its age", 10.5, -7],
      ["the clock is set back an hour and catches up", 3600, -3596],
      ["the clock is set back past the request", 1, -5],
      ["the device slept past the expiry", 1, 30],
    ])("is read again when %s", async (_case, seconds, change) => {
      const view = await seenLow(from);
      view.wait(seconds);
      view.setClock(change);
      view[visit](LOW);
      expect(view.reads.map((read) => read.path).slice(1)).toEqual([LOW]);
      view.reads[1]!.answer(dealsPage("No deals", false));
      await settled();
      expect([view.title(), view.has("disclosure")]).toEqual(["No deals", false]);
    });

    it("is reused while both clocks say it is valid", async () => {
      const view = await seenLow(from);
      view.wait(5);
      view.setClock(-1);
      view[visit](LOW);
      expect([view.has("disclosure"), view.reads.length]).toEqual([true, 1]);
    });

    it("stays dropped once found invalid, even if the clock returns to its window", async () => {
      const view = await seenLow(from);
      view.wait(1);
      view.setClock(-3600);
      view.click(FREE);
      view.reads[1]!.answer(dealsPage("Free", false, [LOW, FREE]));
      await settled();
      view.setClock(3603);
      view[visit](LOW);
      expect(view.reads.at(-1)!.path).toBe(LOW);
    });
  });

  describe("after the page was hidden, when both clocks may have stopped", () => {
    it.each(Object.entries(visits))("reads the %s again, once", async (_name, visit) => {
      const view = await seenLow(visit.from);
      view.setHidden(true);
      view.setHidden(false);
      expect(view.reads.length).toBe(1);
      view[visit.visit](LOW);
      expect(view.reads.map((read) => read.path).slice(1)).toEqual([LOW]);
      view.reads[1]!.answer(dealsPage("No deals", false, [LOW, FREE]));
      await settled();
      expect([view.title(), view.has("disclosure")]).toEqual(["No deals", false]);
      view.click(LOW);
      expect(view.reads.length).toBe(2);
    });

    it.each([
      ["before", "click"],
      ["after", "click"],
      ["before", "back"],
      ["after", "back"],
    ] as const)("asks again for a read answered %s the return, by %s", async (when, visit) => {
      const view = start(FREE, [LOW]);
      view[visit](LOW);
      view.setHidden(true);
      const late = () => view.reads[0]!.answer(dealsPage("Expired", true, [FREE]));
      if (when === "before") late();
      await settled();
      expect(view.title()).toBe("Start");
      view.setHidden(false);
      if (when === "after") late();
      await settled();
      expect([view.title(), view.reads.map((read) => read.path)]).toEqual(["Start", [LOW, LOW]]);
      view.reads[1]!.answer(dealsPage("No deals", false, [FREE, LOW]));
      await settled();
      expect([view.title(), view.has("disclosure")]).toEqual(["No deals", false]);
      expect(view.pushed).toEqual(visit === "click" ? [LOW] : []);
      view.click(LOW);
      expect(view.reads.length).toBe(2);
    });
  });

  it.each([
    ["the read fails", null],
    ["the answer is not a filter page", dealsPage("Other", false, [], null)],
  ])("falls back to a page load when %s", async (_name, answer) => {
    const view = start(LOW, [FREE]);
    view.click(FREE);
    view.reads[0]!.answer(answer);
    await settled();
    expect([view.assigned, view.title(), view.pushed]).toEqual([[FREE], "Start", []]);
  });

  it("falls back to a page load when no answer comes in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const view = start(LOW, [FREE]);
      view.click(FREE);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(view.assigned).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect([view.assigned, view.retry()]).toEqual([[FREE], undefined]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Firefox and Safari cancel a read when the visitor leaves the page.
  describe.each(["click", "back"] as const)("when a read by %s is lost", (visit) => {
    const lose = async () => {
      const view = start(LOW, [FREE, HUMBLE]);
      view[visit](FREE);
      view.reads[0]!.lose();
      await settled();
      return view;
    };

    it("loads no page, so the visitor can leave", async () => {
      const view = await lose();
      expect([view.assigned, view.pushed, view.title()]).toEqual([[], [], "Start"]);
      expect(view.main.getAttribute("aria-busy")).toBeNull();
    });

    it("offers to try again", async () => {
      const view = await lose();
      expect(view.retry()?.href).toBe(FREE);
      view.click(view.retry()!);
      expect([view.retry(), view.reads.length]).toEqual([undefined, 2]);
      view.reads[1]!.answer(dealsPage("Free", false));
      await settled();
      expect([view.title(), view.pushed]).toEqual(["Free", visit === "click" ? [FREE] : []]);
    });

    it("drops the offer when the visitor picks another filter", async () => {
      const view = await lose();
      view.click(HUMBLE);
      expect(view.retry()).toBeUndefined();
    });
  });

  describe("when the visitor leaves while a view is loading", () => {
    const ways = {
      "Back, Reload or a new address": (view: ReturnType<typeof start>) => view.leave(),
      "a link to another page": (view: ReturnType<typeof start>) => view.click("/about"),
    };
    const answers = { "a refusal": null, "a filter page": dealsPage("Free", false) };

    // A page that always listens for this may not be kept for Back.
    it("listens for it only until the view arrives", async () => {
      const view = start(LOW, [FREE]);
      expect(view.hearsLeaving()).toBe(false);
      view.click(FREE);
      expect(view.hearsLeaving()).toBe(true);
      view.reads[0]!.answer(answers["a filter page"]);
      await settled();
      expect([view.title(), view.hearsLeaving()]).toEqual(["Free", false]);
    });

    describe.each(Object.entries(ways))("by %s", (_way, go) => {
      it.each(Object.entries(answers))("ignores %s for a filter", async (_name, answer) => {
        const view = start(LOW, [FREE, "/about"]);
        view.click(FREE);
        go(view);
        view.reads[0]!.answer(answer);
        await settled();
        expect([view.assigned, view.pushed, view.title()]).toEqual([[], [], "Start"]);
      });

      it("does not reload when the view for Back is refused", async () => {
        const view = start(LOW, ["/about"]);
        view.back(FREE);
        go(view);
        view.reads[0]!.answer(null);
        await settled();
        expect([view.assigned, view.retry()?.href]).toEqual([[], FREE]);
      });
    });
  });

  it.each(["leaves by Back, Reload or a new address", "clicks a link to another page"])(
    "drops a filter picked while Back was loading when the visitor %s",
    async (how) => {
      const view = start(LOW, [HUMBLE, "/about"]);
      view.back(FREE);
      view.click(HUMBLE);
      if (how.startsWith("leaves")) view.leave();
      else view.click("/about");
      view.reads[1]!.answer(dealsPage("Humble", true));
      await settled();
      expect([view.assigned, view.pushed, view.title()]).toEqual([[], [], "Start"]);

      // The address still names the view that Back asked for, so a return shows it.
      view.setHidden(true);
      view.setHidden(false);
      expect(view.reads[2]?.path).toBe(FREE);
      view.reads[2]!.answer(dealsPage("Free", false));
      await settled();
      expect([view.pushed, view.title()]).toEqual([[], "Free"]);
    },
  );

  it("lets a filter replace a page that is still opening", async () => {
    const view = start(LOW, [FREE, HUMBLE, "/about"]);
    view.click(FREE);
    expect(view.stopped).toEqual([]);
    view.click("/about");
    view.click(HUMBLE);
    // Stopped before the new read, which it would cancel.
    expect([view.stopped, view.reads.length]).toEqual([[1], 2]);
    view.reads[1]!.answer(dealsPage("Humble", true, [FREE]));
    await settled();
    view.click(FREE);
    expect([view.title(), view.stopped]).toEqual(["Humble", [1]]);
  });

  describe("when a hidden page returns while a link is still opening", () => {
    const before = {
      "nothing else": () => {},
      "a view for Back": (view: ReturnType<typeof start>) => view.back(FREE),
      "a view for Back and then a filter": (view: ReturnType<typeof start>) => {
        view.back(FREE);
        view.click(HUMBLE);
      },
    };
    const returning = (name: string, exit: "link" | "leave" = "link") => {
      const view = start(LOW, [HUMBLE, "/about"]);
      before[name as keyof typeof before](view);
      const first = view.reads.length;
      if (exit === "link") view.click("/about");
      else view.leave();
      view.setHidden(true);
      view.setHidden(false);
      return { view, first };
    };

    it.each(Object.keys(before))("does not stop the link after %s", (name) => {
      const { view, first } = returning(name);
      expect([view.reads.length, view.stopped]).toEqual([first && first + 1, []]);
    });

    it.each(Object.keys(before))("lets the next filter replace the link after %s", (name) => {
      const { view } = returning(name);
      const started = view.reads.length;
      view.click(HUMBLE);
      expect([view.stopped, view.reads.at(-1)?.path]).toEqual([[started], `${HUMBLE}&price=`]);
      // Only once: nothing is opening any more.
      view.click(HUMBLE);
      expect(view.stopped).toEqual([started]);
    });

    it.each([
      ["Back", FREE, "back"],
      ["the price form", "/deals?price_max=10", "submit"],
    ] as const)("lets %s replace the link", (_name, path, visit) => {
      const { view } = returning("nothing else");
      view[visit](visit === "submit" ? path.split("?")[1]! : path);
      expect([view.stopped, view.reads.map((read) => read.path)]).toEqual([[0], [path]]);
    });

    it.each(Object.keys(before).slice(1))(
      "does not reload over the link when the server refuses the read after %s",
      async (name) => {
        const { view } = returning(name);
        view.reads.at(-1)!.answer(null);
        await settled();
        expect([view.assigned, view.retry()?.href]).toEqual([[], FREE]);
      },
    );

    it.each(Object.keys(before).slice(1))(
      "does not reload over a leaving navigation when the server refuses the read after %s",
      async (name) => {
        const { view } = returning(name, "leave");
        view.reads.at(-1)!.answer(null);
        await settled();
        expect([view.assigned, view.retry()?.href]).toEqual([[], FREE]);
      },
    );
  });

  describe("when Back or Forward returns to a place further down than the page on screen", () => {
    const LONG = dealsPage("Long", false);

    it("leaves a saved view to the browser", async () => {
      const view = start(LOW, [ALL]);
      view.click(ALL);
      view.reads[0]!.answer(LONG);
      await settled();
      view.back(LOW);
      view.back(ALL, 2500);
      expect([view.title(), view.scroll.y, view.reads.length]).toEqual(["Long", 2500, 1]);
    });

    it("holds the page still, then goes there with the view", async () => {
      const view = start(LOW, []);
      view.scroll.to(0, 100);
      view.back(ALL, 2500);
      expect([view.scroll.y, view.main.style.minHeight]).toEqual([100, ""]);
      view.reads[0]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 2500]);
    });

    it("goes there when the view arrives before the next frame", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500, false);
      view.reads[0]!.answer(LONG);
      await settled();
      view.frame();
      expect([view.title(), view.scroll.y, view.main.style.minHeight]).toEqual(["Long", 2500, ""]);
    });

    it("goes there after the page was hidden during the read", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500);
      view.setHidden(true);
      view.setHidden(false);
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 2500]);
    });

    it("goes there when the page returns before the capture frame", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500, false);
      view.setHidden(true);
      view.setHidden(false);
      // Clearing temporary height before the long page arrives clamps scroll to the outgoing page.
      view.scroll.to(0, 900);
      view.frame();
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 2500]);
    });

    it("goes to the last place when both come within one frame", async () => {
      const view = start(LOW, []);
      view.back(FREE, 700, false);
      view.back(ALL, 2500, false);
      view.frame();
      expect(view.main.style.minHeight).toBe("");
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 2500]);
    });

    it("starts at the top when the visitor picks a filter instead", async () => {
      const view = start(LOW, [FREE]);
      view.back(ALL, 2500);
      view.click(FREE);
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.pushed, view.scroll.y]).toEqual([[FREE], 0]);
    });

    it("does not reuse the place for a later view", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500);
      view.reads[0]!.answer(LONG);
      await settled();
      // This one arrives before the script has learned its place.
      view.back(FREE, 300, false);
      view.reads[1]!.answer(dealsPage("Free", false));
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Free", 300]);
    });

    it("does not reuse the place for a saved view", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500);
      view.reads[0]!.answer(LONG);
      await settled();
      const before = view.jumped.length;
      view.back(LOW, 0);
      expect([view.title(), view.jumped.slice(before)]).toEqual(["Start", []]);
    });

    it("keeps a same-offset target even if the visitor scrolls before the read finishes", async () => {
      const view = start(LOW, []);
      view.scroll.to(0, 100);
      view.back(ALL, 100);
      view.scroll.to(0, 2500);
      view.reads[0]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 100]);
    });

    it("restores a same-offset target after scrolling during a failed read and retrying", async () => {
      const view = start(LOW, []);
      view.scroll.to(0, 900);
      view.back(ALL, 900);
      view.scroll.to(0, 400);
      view.reads[0]!.lose();
      await settled();
      expect(view.retry()?.href).toBe(ALL);
      view.click(view.retry()!);
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 900]);
    });

    it("restores the saved place after repeated retry failures and a tab return", async () => {
      const view = start(LOW, [ALL]);
      view.back(ALL, 2500);

      for (let attempt = 0; attempt < 2; attempt++) {
        view.reads[attempt]!.lose();
        await settled();
        expect(view.retry()?.href).toBe(ALL);
        view.click(view.retry()!);
      }

      view.setHidden(true);
      view.setHidden(false);
      expect(view.reads.map((read) => read.path)).toEqual([ALL, ALL, ALL, ALL]);
      view.reads[2]!.answer(dealsPage("Interrupted", false));
      await settled();
      expect(view.title()).toBe("Start");
      view.reads[3]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y, view.pushed, view.assigned]).toEqual([
        "Long",
        2500,
        [],
        [],
      ]);
    });

    it("starts at the top after retrying a failed filter click during Back", async () => {
      const view = start(LOW, [FREE]);
      view.back(ALL, 2500);
      view.click(FREE);
      view.reads[1]!.lose();
      await settled();
      expect(view.retry()?.href).toBe(FREE);
      view.click(view.retry()!);
      view.reads[2]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y, view.pushed]).toEqual(["Long", 0, [FREE]]);
    });

    it("captures the place when Back fails before the first frame", async () => {
      const view = start(LOW, []);
      view.back(ALL, 2500, false);
      view.reads[0]!.lose();
      await settled();
      view.frame();
      await settled();
      expect([view.retry()?.href, view.main.style.minHeight]).toEqual([ALL, ""]);
      view.click(view.retry()!);
      view.reads[1]!.answer(LONG);
      await settled();
      expect([view.title(), view.scroll.y]).toEqual(["Long", 2500]);
    });
  });

  describe("when Back or Forward is interrupted before the view arrives", () => {
    const M1000 = "/deals?price_max=1000";
    const M500 = "/deals?price_max=500";
    const long = (links: string[] = []) => dealsPage("Long", true, links);

    async function setupThree(linksOn500: string[] = []) {
      const view = start(ALL, [M1000], "60", 0, null, "Long");
      view.scroll.to(0, 2500);
      view.click(M1000);
      view.reads.at(-1)!.answer(long([M500]));
      await settled();
      view.scroll.to(0, 1200);
      view.click(M500);
      view.reads.at(-1)!.answer(long(linksOn500));
      await settled();
      view.scroll.to(0, 100);
      view.setHidden(true);
      view.setHidden(false);
      return view;
    }

    it("restores the skipped entry on Forward after Back twice, then clears it", async () => {
      const view = await setupThree();
      view.step(-1);
      view.step(-1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(2500);
      view.step(1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(1200);
      view.scroll.to(0, 400);
      view.step(-1);
      view.step(1);
      expect(view.scroll.y).toBe(400);
    });

    it("restores the interrupted entry on Back after Back then Forward", async () => {
      const view = await setupThree();
      view.step(-1);
      view.step(1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(100);
      view.step(-1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(1200);
    });

    it("keeps duplicate URLs separate in history", async () => {
      const view = start(ALL, [M1000], "60", 0, null, "Long");
      view.scroll.to(0, 2500);
      view.click(M1000);
      view.reads.at(-1)!.answer(long([ALL]));
      await settled();
      view.scroll.to(0, 1200);
      view.setHidden(true);
      view.setHidden(false);
      view.click(ALL);
      view.reads.at(-1)!.answer(long([M500]));
      await settled();
      view.scroll.to(0, 100);
      view.click(M500);
      view.reads.at(-1)!.answer(long());
      await settled();
      view.scroll.to(0, 50);
      view.setHidden(true);
      view.setHidden(false);
      view.step(-1);
      view.step(-1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(1200);
      view.step(1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(100);
      view.step(-1);
      view.step(-1);
      expect(view.scroll.y).toBe(2500);
    });

    it("restores an entry abandoned by clicking another filter", async () => {
      const view = await setupThree([FREE]);
      view.step(-1);
      view.click(FREE);
      view.reads.at(-1)!.answer(dealsPage("Free", false));
      await settled();
      view.step(-1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(1200);
    });

    it("restores a cached Back return to a previously interrupted entry and clears it", async () => {
      const view = await setupThree([FREE]);
      view.step(-1);
      view.click(FREE);
      view.reads.at(-1)!.answer(dealsPage("Free", false, [M1000]));
      await settled();
      view.click(M1000);
      view.reads.at(-1)!.answer(long());
      await settled();
      view.step(-1);
      view.step(-1);
      expect(view.scroll.y).toBe(1200);
      view.scroll.to(0, 300);
      view.step(1);
      view.step(-1);
      expect(view.scroll.y).toBe(300);
    });

    it("restores an interrupted entry even when its address already matches the shown view", async () => {
      const view = start(ALL, [M1000], "60", 0, null, "Long");
      view.scroll.to(0, 2500);
      view.click(M1000);
      view.reads.at(-1)!.answer(long([FREE]));
      await settled();
      view.scroll.to(0, 1200);
      view.setHidden(true);
      view.setHidden(false);
      view.step(-1);
      view.click(FREE);
      view.reads.at(-1)!.answer(dealsPage("Free", false, [ALL]));
      await settled();
      view.click(ALL);
      view.reads.at(-1)!.answer(long());
      await settled();
      view.setHidden(true);
      view.setHidden(false);
      view.step(-1);
      view.step(-1);
      expect(view.scroll.y).toBe(2500);
    });

    it("restores on fresh load or reload of an interrupted entry and clears it", async () => {
      const view = start(M1000, [FREE], "60", 0, 1200, "Long");
      view.scroll.to(0, 100);
      view.frame();
      expect(view.scroll.y).toBe(1200);
      view.scroll.to(0, 400);
      view.click(FREE);
      view.reads[0]!.answer(dealsPage("Free", false));
      await settled();
      view.step(-1);
      expect(view.scroll.y).toBe(400);
    });

    it("restores 0 px when an interrupted Back was heading to the top", async () => {
      const view = start(ALL, [M1000], "60", 0, null, "Long");
      view.scroll.to(0, 0);
      view.click(M1000);
      view.reads[0]!.answer(long());
      await settled();
      view.scroll.to(0, 2500);
      view.setHidden(true);
      view.setHidden(false);
      view.step(-1);
      view.step(1);
      view.reads.at(-1)!.answer(long());
      await settled();
      view.step(-1);
      view.reads.at(-1)!.answer(long());
      await settled();
      expect(view.scroll.y).toBe(0);
    });

    it("clears the saved offset and scrolls to top when clicking the same filter", async () => {
      const view = await setupThree([M1000]);
      view.step(-1);
      view.click(M1000);
      view.reads.at(-1)!.answer(long([FREE]));
      await settled();
      expect(view.scroll.y).toBe(0);
      view.scroll.to(0, 300);
      view.click(FREE);
      view.reads.at(-1)!.answer(dealsPage("Free", false));
      await settled();
      view.step(-1);
      expect(view.scroll.y).toBe(300);
    });

    it("ignores non-numeric history state and lets a same-filter click beat a reload offset", () => {
      const foreign = start(M1000, [], "60", 0, { other: 1 }, "Long");
      foreign.scroll.to(0, 100);
      foreign.frame();
      expect(foreign.scroll.y).toBe(100);

      const same = start(M1000, [M1000], "60", 0, 1200, "Long");
      same.scroll.to(0, 100);
      same.click(M1000);
      same.frame();
      expect(same.scroll.y).toBe(0);
    });
  });

  describe("when a fresh load finishes after late resources", () => {
    it("restores the saved offset again after load and clears it once complete", async () => {
      const view = start(ALL, [FREE], "60", 0, 2500, "Long", "interactive");
      view.scroll.to(0, 100);
      view.frame();
      expect(view.scroll.y).toBe(2500);
      view.scroll.to(0, 100);
      view.finishLoad();
      expect(view.scroll.y).toBe(2500);
      view.scroll.to(0, 400);
      view.click(FREE);
      view.reads[0]!.answer(dealsPage("Free", false));
      await settled();
      view.step(-1);
      expect(view.scroll.y).toBe(400);
    });

    it("restores 0 px again after load when overwritten by a scrolled position", () => {
      const view = start(ALL, [FREE], "60", 0, 0, "Long", "interactive");
      view.scroll.to(0, 2500);
      view.frame();
      expect(view.scroll.y).toBe(0);
      view.scroll.to(0, 2500);
      view.finishLoad();
      expect(view.scroll.y).toBe(0);
    });

    it("does not yank a failed filter click back to the saved offset when load fires", async () => {
      const view = start(ALL, [FREE], "60", 0, 2500, "Long", "interactive");
      view.frame();
      expect(view.scroll.y).toBe(2500);
      view.click(FREE);
      view.reads[0]!.lose();
      await settled();
      view.scroll.to(0, 0);
      view.finishLoad();
      expect(view.scroll.y).toBe(0);
    });

    it("lands at the top when a filter click is pending as load fires", async () => {
      const view = start(ALL, [FREE], "60", 0, 2500, "Long", "interactive");
      view.frame();
      expect(view.scroll.y).toBe(2500);
      view.click(FREE);
      view.finishLoad();
      view.reads[0]!.answer(dealsPage("Free", false));
      await settled();
      expect(view.scroll.y).toBe(0);
    });

    it("restores and clears when load fires before the first frame", async () => {
      const view = start(ALL, [FREE], "60", 0, 2500, "Long", "interactive");
      view.scroll.to(0, 100);
      view.finishLoad(false);
      view.frame();
      expect(view.scroll.y).toBe(2500);
      view.scroll.to(0, 400);
      view.click(FREE);
      view.reads[0]!.answer(dealsPage("Free", false));
      await settled();
      view.step(-1);
      expect(view.scroll.y).toBe(400);
    });

    it("listens for load only while loading with a stored offset, and once", () => {
      expect(start(ALL, [], "60", 0, 2500, "Long", "complete").hearsLoad()).toBe(false);
      expect(start(ALL, [], "60", 0, null, "Long", "interactive").hearsLoad()).toBe(false);
      const view = start(ALL, [], "60", 0, 2500, "Long", "interactive");
      expect(view.hearsLoad()).toBe(true);
      view.finishLoad();
      expect(view.hearsLoad()).toBe(false);
    });
  });

  it("leaves offers, other pages and the old directory to the browser", () => {
    const links = ["/deals?out=1&source=hub", "/games/example", "/deals?view=games", "#main"];
    const view = start(LOW, links);
    expect(links.map(view.click)).toEqual([false, false, false, false]);
    expect(view.reads).toEqual([]);
  });
});
