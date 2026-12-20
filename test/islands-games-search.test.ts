import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const script = readFileSync(
  new NodeURL("../public/islands/games-search.js", import.meta.url),
  "utf8",
);

type Listener = (event: Record<string, unknown>) => void;

class MockEl {
  tagName: string;
  id = "";
  className = "";
  type = "";
  href = "";
  value = "";
  defaultValue = "";
  hidden = false;
  children: MockEl[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  clicked = 0;
  focused = 0;
  private _text = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._text = v;
    this.children = [];
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
    if (name === "id") this.id = String(val);
    if (name === "href") this.href = String(val);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  appendChild(child: MockEl) {
    this.children.push(child);
    return child;
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    let prevented = false;
    const event = {
      type,
      isComposing: false,
      preventDefault() {
        prevented = true;
      },
      ...extra,
    };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
    return prevented;
  }
  click() {
    this.clicked++;
    this.dispatch("click");
  }
  focus() {
    this.focused++;
  }
  scrollIntoView() {}
  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }
  findAll(pred: (el: MockEl) => boolean): MockEl[] {
    const out: MockEl[] = [];
    const walk = (node: MockEl) => {
      if (pred(node)) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this);
    return out;
  }
}

function mountIsland({
  initialValue = "",
  defaultValue = "",
  hidden = [] as [string, string][],
  fetchImpl,
  focusedAtStart = false,
}: {
  initialValue?: string;
  defaultValue?: string;
  hidden?: [string, string][];
  fetchImpl: (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>;
  focusedAtStart?: boolean;
}) {
  const root = new MockEl("search");
  const form = new MockEl("form");
  const input = new MockEl("input");
  input.id = "game-title-search";
  input.value = initialValue;
  input.defaultValue = defaultValue;
  input.setAttribute("maxlength", "80");

  const panel = new MockEl("div");
  panel.id = "game-title-search-panel";
  panel.hidden = true;
  const status = new MockEl("p");
  status.id = "game-title-search-status";

  const hiddenInputs = hidden.map(([name, value]) => {
    const el = new MockEl("input");
    el.setAttribute("type", "hidden");
    el.setAttribute("name", name);
    el.value = value;
    return el;
  });

  Object.assign(form, {
    querySelectorAll: (sel: string) => (sel.includes("hidden") ? hiddenInputs : []),
  });
  Object.assign(root, {
    querySelector: (sel: string) => {
      if (sel === "form") return form;
      if (sel === "#game-title-search") return input;
      if (sel === "#game-title-search-panel") return panel;
      if (sel === "#game-title-search-status") return status;
      return null;
    },
  });

  const doc = {
    activeElement: focusedAtStart ? input : null,
    querySelector: (sel: string) => (sel === "[data-games-search]" ? root : null),
    createElement: (tag: string) => new MockEl(tag),
  };

  const fetchMock = vi.fn(fetchImpl);
  runInNewContext(script, {
    document: doc,
    URLSearchParams,
    AbortController,
    Intl,
    Map,
    Array,
    Number,
    String,
    Error,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    fetch: fetchMock,
  });

  return { root, form, input, panel, status, fetchMock };
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("public/islands/games-search.js", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("captures early keystrokes typed before script load, narrows non-truncated results client-side, and disambiguates namesakes", async () => {
    const { input, panel, fetchMock } = mountIsland({
      initialValue: "Dri",
      defaultValue: "",
      hidden: [["platform", "Linux"]],
      fetchImpl: async () =>
        jsonResponse({
          query: "Dri",
          hasMore: false,
          games: [
            {
              slug: "drift-vale",
              name: "Drift Vale",
              releaseYear: "2024",
              platforms: ["PC (Microsoft Windows)", "Xbox Series X|S"],
              genres: ["Role-playing (RPG)"],
              priceUsdCents: 1999,
              stores: ["Steam", "Humble Bundle"],
            },
            {
              slug: "drift-vale-2016",
              name: "Drift Vale",
              releaseYear: "2016",
              platforms: ["PC (Microsoft Windows)", "Linux"],
              genres: ["Strategy"],
              priceUsdCents: null,
              stores: [],
            },
            {
              slug: "drifter-zero",
              name: "Drifter Zero",
              releaseYear: "2023",
              platforms: ["PC (Microsoft Windows)"],
              genres: ["Action"],
              priceUsdCents: 499,
              stores: ["Steam"],
            },
          ],
        }),
    });

    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/games/search.json?platform=Linux&q=Dri");

    input.value = "Drift Vale";
    input.dispatch("input");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(panel.hidden).toBe(false);

    const options = panel.findAll((el) => el.getAttribute("role") === "option");
    expect(options.map((el) => el.href)).toEqual(["/games/drift-vale", "/games/drift-vale-2016"]);
    expect(options[0]?.textContent).toContain("2024 · PC, Xbox Series X|S · Role-playing (RPG)");
    expect(options[0]?.textContent).toContain("From USD");
    expect(options[0]?.textContent).toContain("Steam, Humble Bundle");
    expect(options[1]?.textContent).toContain("2016 · PC, Linux · Strategy");
    expect(options[1]?.textContent).not.toContain("From USD");

    expect(input.dispatch("keydown", { key: "ArrowDown" })).toBe(true);
    expect(input.dispatch("keydown", { key: "ArrowDown" })).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1]?.id);
    expect(input.dispatch("keydown", { key: "Enter" })).toBe(true);
    expect(options[1]?.clicked).toBe(1);
    expect(options[0]?.clicked).toBe(0);
  });

  it("discards out-of-order stale responses and renders empty state with clear button", async () => {
    let resolveSlow!: (v: unknown) => void;
    let resolveFast!: (v: unknown) => void;
    const { input, panel, fetchMock } = mountIsland({
      fetchImpl: (url) =>
        new Promise((resolve) => {
          if (url.includes("q=Drift")) resolveSlow = resolve;
          else resolveFast = resolve;
        }),
    });

    input.value = "Drift";
    input.dispatch("input");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    input.value = "Kestrel";
    input.dispatch("input");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFast(
      jsonResponse({
        query: "Kestrel",
        hasMore: false,
        games: [
          {
            slug: "kestrel-run",
            name: "Kestrel Run",
            releaseYear: "2026",
            platforms: ["PC (Microsoft Windows)"],
            genres: ["Shooter"],
            priceUsdCents: 1499,
            stores: ["Steam"],
          },
        ],
      }),
    );
    await flush();

    resolveSlow(
      jsonResponse({
        query: "Drift",
        hasMore: false,
        games: [
          {
            slug: "drift-vale",
            name: "Drift Vale",
            releaseYear: "2024",
            platforms: ["PC (Microsoft Windows)"],
            genres: ["RPG"],
            priceUsdCents: 1999,
            stores: ["Steam"],
          },
        ],
      }),
    );
    await flush();

    const options = panel.findAll((el) => el.getAttribute("role") === "option");
    expect(options.map((el) => el.href)).toEqual(["/games/kestrel-run"]);

    input.value = "Kestrel ZZZ";
    input.dispatch("input");
    await flush();
    expect(panel.findAll((el) => el.getAttribute("data-search-empty") === "true")).toHaveLength(1);
    const clear = panel.findAll((el) => el.getAttribute("data-search-clear") === "true")[0];
    expect(clear).toBeDefined();
    clear?.click();
    expect(input.value).toBe("");
    expect(panel.hidden).toBe(true);
    expect(input.focused).toBe(1);
  });

  it("recovers inline from an HTTP 503 error without losing the typed query", async () => {
    let fail = true;
    const { input, panel, fetchMock } = mountIsland({
      fetchImpl: async () => {
        if (fail) return jsonResponse({ error: "search_unavailable" }, false, 503);
        return jsonResponse({
          query: "Drift Vale",
          hasMore: false,
          games: [
            {
              slug: "drift-vale",
              name: "Drift Vale",
              releaseYear: "2024",
              platforms: ["PC (Microsoft Windows)"],
              genres: ["RPG"],
              priceUsdCents: 1999,
              stores: ["Steam"],
            },
          ],
        });
      },
    });

    input.value = "Drift Vale";
    input.dispatch("input");
    await flush();

    expect(input.value).toBe("Drift Vale");
    expect(panel.findAll((el) => el.getAttribute("data-search-error") === "failed")).toHaveLength(
      1,
    );
    const retry = panel.findAll((el) => el.getAttribute("data-search-retry") === "true")[0];
    expect(retry).toBeDefined();

    fail = false;
    retry?.click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const options = panel.findAll((el) => el.getAttribute("role") === "option");
    expect(options.map((el) => el.href)).toEqual(["/games/drift-vale"]);
  });

  it("re-fetches when a prefix result set is truncated and ignores Enter during IME composition", async () => {
    const { input, panel, fetchMock } = mountIsland({
      fetchImpl: async (url) => {
        if (new URL(url, "https://x.test").searchParams.get("q") === "Amb") {
          return jsonResponse({
            query: "Amb",
            hasMore: true,
            games: [
              {
                slug: "amber-bastion",
                name: "Amber Bastion",
                releaseYear: "2025",
                platforms: ["PC (Microsoft Windows)"],
                genres: ["Action"],
                priceUsdCents: 999,
                stores: ["Steam"],
              },
            ],
          });
        }
        return jsonResponse({
          query: "Amber Spire",
          hasMore: false,
          games: [
            {
              slug: "amber-spire",
              name: "Amber Spire",
              releaseYear: "2024",
              platforms: ["PC (Microsoft Windows)"],
              genres: ["Strategy"],
              priceUsdCents: null,
              stores: [],
            },
          ],
        });
      },
    });

    input.value = "Amb";
    input.dispatch("input");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    input.value = "Amber Spire";
    input.dispatch("input");
    vi.advanceTimersByTime(100);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const options = panel.findAll((el) => el.getAttribute("role") === "option");
    expect(options.map((el) => el.href)).toEqual(["/games/amber-spire"]);

    expect(input.dispatch("keydown", { key: "ArrowDown" })).toBe(true);
    // Enter while composing must not activate the option.
    expect(input.dispatch("keydown", { key: "Enter", isComposing: true })).toBe(false);
    expect(options[0]?.clicked).toBe(0);
  });

  it("never renders stale truncated prefix rows when a longer query is already typed", async () => {
    let resolveShort: (value: ReturnType<typeof jsonResponse>) => void = () => {};
    const { input, panel, fetchMock } = mountIsland({
      fetchImpl: (url) => {
        const q = new URL(url, "https://x.test").searchParams.get("q");
        if (q === "Dri") {
          return new Promise((resolve) => {
            resolveShort = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            query: "Drift Vale",
            hasMore: false,
            games: [
              {
                slug: "drift-vale",
                name: "Drift Vale",
                releaseYear: "2024",
                platforms: ["PC (Microsoft Windows)"],
                genres: ["RPG"],
                priceUsdCents: 1999,
                stores: ["Steam"],
              },
            ],
          }),
        );
      },
    });

    input.value = "Dri";
    input.dispatch("input");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    input.value = "Drift Vale";
    input.dispatch("input");

    resolveShort(
      jsonResponse({
        query: "Dri",
        hasMore: true,
        games: [
          {
            slug: "drift-vale",
            name: "Drift Vale",
            releaseYear: "2024",
            platforms: ["PC (Microsoft Windows)"],
            genres: ["RPG"],
            priceUsdCents: 1999,
            stores: ["Steam"],
          },
          {
            slug: "unrelated-dri-game",
            name: "Drifter Synth",
            releaseYear: "2023",
            platforms: ["PC (Microsoft Windows)"],
            genres: ["Action"],
            priceUsdCents: null,
            stores: [],
          },
        ],
      }),
    );
    await flush();
    await flush();

    const options = panel.findAll((el) => el.getAttribute("role") === "option");
    expect(options.map((el) => el.href)).toEqual(["/games/drift-vale"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
