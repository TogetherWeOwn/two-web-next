import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { dealsJsonLd } from "../src/games/catalog-seo";

type Listener = (event: FakeEvent) => void;

class FakeEvent {
  type: string;
  target: FakeElement | null;
  button: number;
  defaultPrevented = false;
  metaKey = false;
  ctrlKey = false;
  shiftKey = false;
  altKey = false;
  constructor(type: string, target: FakeElement | null = null, init: Partial<FakeEvent> = {}) {
    this.type = type;
    this.target = target;
    this.button = init.button ?? 0;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild(child: FakeNode): FakeNode {
    if (child instanceof FakeFragment) {
      const kids = [...child.childNodes];
      for (const k of kids) this.appendChild(k);
      child.childNodes = [];
      return child;
    }
    child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) return this.appendChild(child);
    if (child instanceof FakeFragment) {
      const kids = [...child.childNodes];
      child.childNodes = [];
      for (const k of kids) {
        k.remove();
        k.parentNode = this;
      }
      this.childNodes.splice(idx, 0, ...kids);
      return child;
    }
    child.remove();
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes: Array<FakeNode | string>) {
    for (const c of [...this.childNodes]) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) {
      this.appendChild(typeof n === "string" ? new FakeText(n) : n);
    }
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.replaceChildren(val ? new FakeText(val) : new FakeFragment());
  }
  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super();
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(val: string) {
    this.data = val;
  }
}

class FakeFragment extends FakeNode {}

class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  value = "";
  target = "";
  dataset: Record<string, string> = {};
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  get id() {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", v);
  }
  get className() {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get classList() {
    const classes = () => (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => classes().includes(c),
    };
  }
  get href() {
    const raw = this.attrs.get("href") ?? "";
    if (!raw) return "";
    try {
      return new URL(raw, "https://next.example.test/deals").href;
    } catch {
      return raw;
    }
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(val);
    }
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  focus() {}
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchEvent(ev: FakeEvent) {
    ev.target = ev.target ?? this;
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        for (const fn of cur.listeners.get(ev.type) ?? []) fn(ev);
      }
      cur = cur.parentNode;
    }
  }
  matches(selector: string): boolean {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (matchSimple(this, part)) return true;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(">").map((s) => s.trim());
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (parts.length === 1) {
            if (child.matches(parts[0]!)) out.push(child);
          } else if (parts.length === 2) {
            if (
              child.matches(parts[1]!) &&
              child.parentNode instanceof FakeElement &&
              child.parentNode.matches(parts[0]!)
            ) {
              out.push(child);
            }
          }
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchSimple(el: FakeElement, sel: string): boolean {
  let rem = sel;
  const tagMatch = rem.match(/^[a-zA-Z0-9-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }
  while (rem.length > 0) {
    if (rem[0] === "#") {
      const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rem = rem.slice(m[0].length);
    } else if (rem[0] === ".") {
      const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1]!)) return false;
      rem = rem.slice(m[0].length);
    } else if (rem[0] === "[") {
      const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) return false;
      const attrName = m[1]!;
      const expected = m[2] ?? m[3] ?? m[4];
      if (expected === undefined) {
        if (!el.hasAttribute(attrName)) return false;
      } else if (el.getAttribute(attrName) !== expected) {
        return false;
      }
      rem = rem.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function makeHarness(
  rootDir: "assets" | "public",
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  initialUrl = "https://next.example.test/deals",
) {
  const head = new FakeElement("head");
  const canonical = new FakeElement("link");
  canonical.setAttribute("rel", "canonical");
  canonical.setAttribute("href", "https://next.example.test/deals");
  head.appendChild(canonical);
  const desc = new FakeElement("meta");
  desc.setAttribute("name", "description");
  desc.setAttribute("content", "Initial");
  head.appendChild(desc);

  const root = new FakeElement("main");
  root.setAttribute("data-island", "deals-filter");
  root.setAttribute(
    "data-stores",
    JSON.stringify([
      { slug: "humble", name: "Humble Bundle", key: "humble-bundle" },
      { slug: "steam", name: "Steam", key: "steam" },
    ]),
  );
  root.setAttribute("data-games-enabled", "1");
  root.setAttribute("data-load-error", "Could not update deals right now. Try again.");

  const heading = new FakeElement("h1");
  heading.setAttribute("data-deals-heading", "");
  heading.textContent = "Game deals";
  root.appendChild(heading);

  const storesNav = new FakeElement("nav");
  storesNav.setAttribute("data-deals-stores", "");
  const allStore = new FakeElement("a");
  allStore.setAttribute("href", "/deals");
  allStore.setAttribute("data-store-slug", "");
  allStore.setAttribute("aria-current", "page");
  allStore.textContent = "All stores";
  const humbleLink = new FakeElement("a");
  humbleLink.setAttribute("href", "/deals?store=humble");
  humbleLink.setAttribute("data-store-slug", "humble");
  humbleLink.textContent = "Humble Bundle";
  const steamLink = new FakeElement("a");
  steamLink.setAttribute("href", "/deals?store=steam");
  steamLink.setAttribute("data-store-slug", "steam");
  steamLink.textContent = "Steam";
  storesNav.appendChild(allStore);
  storesNav.appendChild(humbleLink);
  storesNav.appendChild(steamLink);
  root.appendChild(storesNav);

  const priceNav = new FakeElement("nav");
  priceNav.setAttribute("data-deals-price", "");
  const allPrice = new FakeElement("a");
  allPrice.setAttribute("href", "/deals");
  allPrice.setAttribute("data-price-filter", "");
  allPrice.setAttribute("aria-current", "page");
  const freeLink = new FakeElement("a");
  freeLink.setAttribute("href", "/deals?price=free");
  freeLink.setAttribute("data-price-filter", "free");
  const lowLink = new FakeElement("a");
  lowLink.setAttribute("href", "/deals?price=low");
  lowLink.setAttribute("data-price-filter", "low");
  priceNav.appendChild(allPrice);
  priceNav.appendChild(freeLink);
  priceNav.appendChild(lowLink);
  root.appendChild(priceNav);

  const budgetHost = new FakeElement("div");
  budgetHost.setAttribute("data-deals-budget", "");
  const form = new FakeElement("form");
  form.className = "budget-form";
  const budgetInput = new FakeElement("input");
  budgetInput.id = "deals-price-max";
  budgetInput.setAttribute("name", "price_max");
  const controls = new FakeElement("div");
  controls.className = "budget-controls";
  controls.appendChild(budgetInput);
  const submitBtn = new FakeElement("button");
  submitBtn.setAttribute("type", "submit");
  controls.appendChild(submitBtn);
  const help = new FakeElement("p");
  help.id = "deals-budget-help";
  form.appendChild(controls);
  form.appendChild(help);
  budgetHost.appendChild(form);
  root.appendChild(budgetHost);

  const statusEl = new FakeElement("p");
  statusEl.setAttribute("data-deals-status", "");
  root.appendChild(statusEl);

  const resultsHost = new FakeElement("div");
  resultsHost.setAttribute("data-deals-results", "");
  const ul = new FakeElement("ul");
  ul.className = "deals-grid";
  const ssrLi = new FakeElement("li");
  ssrLi.setAttribute("data-deal-id", "ssr-1");
  ssrLi.setAttribute("data-deal-low", "1");
  ssrLi.setAttribute("data-deal-until", new Date(Date.now() + 3_600_000).toISOString());
  ssrLi.setAttribute("data-deal-sponsored", "0");
  ul.appendChild(ssrLi);
  resultsHost.appendChild(ul);
  root.appendChild(resultsHost);

  const docRoot = new FakeElement("html");
  docRoot.appendChild(head);
  docRoot.appendChild(root);

  const winListeners = new Map<string, Listener[]>();
  const locationObj = new URL(initialUrl);
  const historyStack: string[] = [locationObj.href];
  let historyIdx = 0;

  const setLoc = (href: string) => {
    const u = new URL(href, locationObj.href);
    locationObj.href = u.href;
  };

  const windowObj = {
    location: locationObj,
    history: {
      pushState: (_s: unknown, _t: string, url: string) => {
        setLoc(url);
        historyStack.splice(historyIdx + 1);
        historyStack.push(locationObj.href);
        historyIdx = historyStack.length - 1;
      },
      back: () => {
        if (historyIdx > 0) {
          historyIdx--;
          setLoc(historyStack[historyIdx]!);
          for (const fn of winListeners.get("popstate") ?? []) fn(new FakeEvent("popstate"));
        }
      },
    },
    addEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const documentObj = {
    title: "Game deals · Together We Own",
    head,
    activeElement: null as FakeElement | null,
    querySelector: (sel: string) => docRoot.querySelector(sel),
    querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (t: string) => new FakeText(t),
    createDocumentFragment: () => new FakeFragment(),
  };

  let nowMs = Date.now();
  const FakeDate = Object.assign(
    function (...args: ConstructorParameters<typeof Date>) {
      return args.length ? new Date(...args) : new Date(nowMs);
    },
    {
      now: () => nowMs,
      parse: Date.parse,
      UTC: Date.UTC,
    },
  );

  const script = readFileSync(
    new URL(`../${rootDir}/islands/deals-filter.js`, import.meta.url),
    "utf8",
  );
  runInNewContext(script, {
    window: windowObj,
    document: documentObj,
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    TextDecoder,
    Date: FakeDate,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    RegExp,
    Math,
    Promise,
    Error,
    encodeURIComponent,
    Infinity,
  });

  return {
    root,
    head,
    document: documentObj,
    window: windowObj,
    heading,
    steamLink,
    humbleLink,
    allStore,
    freeLink,
    lowLink,
    allPrice,
    form,
    budgetInput,
    resultsHost,
    statusEl,
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
  };
}

function sampleDeal(overrides: Record<string, unknown> = {}) {
  return {
    id: "steam-1",
    game: "Drift Vale",
    slug: "drift-vale",
    gameHref: "/games/drift-vale?offer=steam:550001&region=us",
    coverUrl: null,
    store: "Steam",
    storeKey: "steam",
    href: "https://store.steampowered.com/app/550001/",
    sponsored: false,
    price: "USD 9.99",
    amount: 9.99,
    currency: "USD",
    localPriceMinor: 999,
    regularPrice: "USD 19.99",
    percentOff: 50,
    historicalLow: "USD 9.99",
    isHistoricalLow: true,
    observedAt: "2026-12-20T12:00:00.000Z",
    observedLabel: "Dec 20, 2026, 12:00 PM UTC",
    validUntil: new Date(Date.now() + 3_600_000).toISOString(),
    hubIncluded: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

describe.each(["assets", "public"] as const)("%s/islands/deals-filter.js", (rootDir) => {
  it("makes zero fetches on load, hydrates once on filter click, and matches server JSON-LD and SQL reinterleave", async () => {
    const validUntil = new Date(Date.now() + 3_600_000).toISOString();
    const humbleDeal = sampleDeal({
      id: "humble-1",
      game: "Kestrel Run",
      slug: "kestrel-run",
      gameHref: "/games/kestrel-run",
      store: "Humble Bundle",
      storeKey: "humble-bundle",
      href: "https://www.humblebundle.com/store/kestrel-run?partner=two",
      sponsored: true,
      price: "USD 14.99",
      amount: 14.99,
      localPriceMinor: 1499,
      regularPrice: null,
      percentOff: null,
      isHistoricalLow: false,
      validUntil,
    });
    const steamDeal = sampleDeal({ validUntil });
    const steamFree = sampleDeal({
      id: "steam-free-1",
      game: "Alpha Free",
      slug: "alpha-free",
      price: "USD 0.00",
      amount: 0,
      localPriceMinor: 0,
      regularPrice: null,
      percentOff: null,
      isHistoricalLow: false,
      validUntil,
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/deals/filter?store=steam") {
        return jsonResponse({
          store: "Steam",
          storeSlug: "steam",
          stores: [
            { slug: "humble", name: "Humble Bundle", key: "humble-bundle" },
            { slug: "steam", name: "Steam", key: "steam" },
          ],
          observedLabels: { [steamDeal.observedAt]: steamDeal.observedLabel },
          deals: [steamDeal],
        });
      }
      if (url === "/deals/filter?bundle=1") {
        return jsonResponse({
          bundle: true,
          canonicalOrigin: "https://next.example.test",
          stores: [
            { slug: "humble", name: "Humble Bundle", key: "humble-bundle" },
            { slug: "steam", name: "Steam", key: "steam" },
          ],
          observedLabels: { [steamDeal.observedAt]: steamDeal.observedLabel },
          budgetComplete: true,
          sale: [humbleDeal, steamDeal],
          free: [steamFree],
          budget: [humbleDeal, steamFree, steamDeal],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const h = makeHarness(rootDir, fetchMock);
    expect(fetchMock).not.toHaveBeenCalled();

    // Click Steam -> lean targeted fetch first, then post-paint bundle warm-up once
    h.steamLink.dispatchEvent(new FakeEvent("click", h.steamLink));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "/deals/filter?store=steam",
      "/deals/filter?bundle=1",
    ]);
    expect(h.heading.textContent).toBe("Steam game deals");
    expect(h.resultsHost.querySelectorAll("ul.deals-grid > li")).toHaveLength(1);
    expect(h.statusEl.textContent).toBe("Showing 1 deal.");

    // Exact JSON-LD parity with server dealsJsonLd
    const jsonLdNode = h.head.querySelector('script[data-testid="catalog-jsonld"]');
    expect(jsonLdNode?.textContent).toBe(
      dealsJsonLd(
        "https://next.example.test/deals?store=steam",
        [steamDeal as never],
        true,
        "Steam",
      ),
    );

    // Humble + Free -> true 0-card empty state with Show all prices link, zero extra fetches
    const liveHumble =
      h.root.querySelector('nav[data-deals-stores] a[href="/deals?store=humble"]') ??
      h.root.querySelectorAll("a").find((a) => a.getAttribute("href") === "/deals?store=humble")!;
    liveHumble.dispatchEvent(new FakeEvent("click", liveHumble));
    h.freeLink.dispatchEvent(new FakeEvent("click", h.freeLink));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(h.resultsHost.textContent).toContain(
      "There are no verified free Humble Bundle offers right now.",
    );
    expect(h.statusEl.textContent).toBe("Showing 0 deals.");

    // All stores + budget <= 15 -> reinterleaves humble-bundle then steam, zero extra fetches
    const liveAll = h.root
      .querySelectorAll("a")
      .find((a) => a.getAttribute("href") === "/deals?price=free")!;
    liveAll.dispatchEvent(new FakeEvent("click", liveAll));
    h.allPrice.dispatchEvent(new FakeEvent("click", h.allPrice));
    const liveForm = h.root.querySelector("form.budget-form")!;
    const liveInput = h.root.querySelector("#deals-price-max")!;
    liveInput.value = "15";
    liveForm.dispatchEvent(new FakeEvent("submit", liveForm));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const budgetIds = h.resultsHost
      .querySelectorAll("ul.deals-grid > li")
      .map((li) => li.getAttribute("data-deal-id"));
    expect(budgetIds).toEqual(["humble-1", "steam-free-1", "steam-1"]);

    // Invalid budget -> zero fetches, aria-invalid="true", 0 deals
    liveInput.value = "abc";
    liveForm.dispatchEvent(new FakeEvent("submit", liveForm));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(liveInput.getAttribute("aria-invalid")).toBe("true");
    expect(h.statusEl.textContent).toBe("Showing 0 deals.");

    // Browser Back returns to budget=15 cleanly
    h.window.history.back();
    expect(h.statusEl.textContent).toBe("Showing 3 deals.");
  });

  it("piggybacks rapid filter switches onto the single in-flight bundle and renders only the final selection", async () => {
    let resolveBundle!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveBundle = resolve;
        }),
    );

    const h = makeHarness(rootDir, fetchMock);
    // Focus budget input to kick off bundle warmup (wait 50ms), then rapidly switch Steam -> Humble while bundle is in flight
    h.budgetInput.dispatchEvent(new FakeEvent("focusin", h.budgetInput));
    await new Promise((r) => setTimeout(r, 55));
    h.steamLink.dispatchEvent(new FakeEvent("click", h.steamLink));
    h.humbleLink.dispatchEvent(new FakeEvent("click", h.humbleLink));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveBundle(
      jsonResponse({
        bundle: true,
        canonicalOrigin: "https://next.example.test",
        budgetComplete: true,
        sale: [
          sampleDeal({ id: "steam-1", store: "Steam", storeKey: "steam" }),
          sampleDeal({ id: "humble-1", store: "Humble Bundle", storeKey: "humble-bundle" }),
        ],
        free: [],
        budget: [],
      }),
    );
    await flush();

    expect(h.heading.textContent).toBe("Humble Bundle game deals");
    const ids = h.resultsHost
      .querySelectorAll("ul.deals-grid > li")
      .map((li) => li.getAttribute("data-deal-id"));
    expect(ids).toEqual(["humble-1"]);
  });

  it("aborts and ignores stale out-of-order targeted responses and expires cached bundles after validUntil", async () => {
    const shortUntil = new Date(Date.now() + 5_000).toISOString();
    const signals: AbortSignal[] = [];
    let resolveSlow!: (res: Response) => void;
    let resolveFast!: (res: Response) => void;
    let steamCalls = 0;

    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      if (url === "/deals/filter?store=steam") {
        steamCalls++;
        const dealUntil =
          steamCalls === 1 ? shortUntil : new Date(Date.now() + 60_000).toISOString();
        return Promise.resolve(
          jsonResponse({
            deals: [sampleDeal({ id: `steam-v${steamCalls}`, validUntil: dealUntil })],
          }),
        );
      }
      if (url === "/deals/filter?bundle=1") {
        const dealUntil =
          steamCalls <= 1 ? shortUntil : new Date(Date.now() + 60_000).toISOString();
        return Promise.resolve(
          jsonResponse({
            bundle: true,
            canonicalOrigin: "https://next.example.test",
            budgetComplete: false,
            sale: [sampleDeal({ id: `steam-v${steamCalls}`, validUntil: dealUntil })],
            free: [],
            budget: [],
          }),
        );
      }
      if (url.includes("price_max=25")) {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (url.includes("price_max=10")) {
        return new Promise<Response>((resolve) => {
          resolveFast = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const h = makeHarness(rootDir, fetchMock);
    // Hydrate bundle (budgetComplete: false forces targeted fetch for price_max)
    h.steamLink.dispatchEvent(new FakeEvent("click", h.steamLink));
    await flush();
    const liveAll2 = h.root.querySelectorAll("a").find((a) => a.getAttribute("href") === "/deals")!;
    liveAll2.dispatchEvent(new FakeEvent("click", liveAll2));

    // Rapidly submit $25 then $10; $10 resolves BEFORE $25
    const liveForm = h.root.querySelector("form.budget-form")!;
    const liveInput = h.root.querySelector("#deals-price-max")!;
    liveInput.value = "25";
    liveForm.dispatchEvent(new FakeEvent("submit", liveForm));
    const slowSignal = signals.at(-1);
    liveInput.value = "10";
    liveForm.dispatchEvent(new FakeEvent("submit", liveForm));

    expect(slowSignal?.aborted).toBe(true);
    resolveFast(
      jsonResponse({
        deals: [sampleDeal({ id: "fast-10", price: "USD 9.99", validUntil: shortUntil })],
      }),
    );
    await flush();
    expect(
      h.resultsHost
        .querySelectorAll("ul.deals-grid > li")
        .map((li) => li.getAttribute("data-deal-id")),
    ).toEqual(["fast-10"]);

    // Late resolution of $25 must NOT overwrite $10
    resolveSlow(
      jsonResponse({
        deals: [sampleDeal({ id: "stale-25", price: "USD 24.99", validUntil: shortUntil })],
      }),
    );
    await flush();
    expect(
      h.resultsHost
        .querySelectorAll("ul.deals-grid > li")
        .map((li) => li.getAttribute("data-deal-id")),
    ).toEqual(["fast-10"]);

    // Advance past validUntil -> bundle expires and triggers fresh fetch
    h.advanceNow(10_000);
    const liveSteam2 = h.root
      .querySelectorAll("a")
      .find((a) => a.getAttribute("href") === "/deals?store=steam")!;
    liveSteam2.dispatchEvent(new FakeEvent("click", liveSteam2));
    await flush();
    expect(steamCalls).toBe(2);
    expect(
      h.resultsHost
        .querySelectorAll("ul.deals-grid > li")
        .map((li) => li.getAttribute("data-deal-id")),
    ).toEqual(["steam-v2"]);
  });
});
