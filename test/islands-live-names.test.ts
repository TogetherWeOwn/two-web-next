import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const script = readFileSync("public/islands/live.js", "utf8");

/** What the site answers: who is named in voice, and how many people are there. */
type Answer = { names: string[]; count: number };
type Failure = 403 | 410 | 503 | "offline" | "redirect" | "silence";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** An open page with one live part, whose site and socket the test controls. */
function openPage(path: string, shown: Answer) {
  const site = { answer: { ...shown } as Answer | Failure, reads: 0 };
  const loadedAt = performance.now();
  const sockets: { message?: (event: { data: string }) => void }[] = [];
  const part = (page: Answer) => ({
    dataset: { live: "voice" },
    isConnected: true,
    page,
    isEqualNode: () => false,
    replaceWith: (next: { page: Answer }) => Object.assign(shown, next.page),
  });
  const feed = (rev: string) => ({ dataset: { liveRev: rev, liveAge: "0" } });
  const namesOf = (page: Answer) =>
    page.names.length > 0 ? [{ remove: () => (page.names = []) }] : [];
  const elements: Record<string, () => unknown[]> = {
    "[data-live-rev]": () => [feed("r1")],
    "[data-live]": () => [{ ...part(shown), nodeName: "OPEN" }],
    "[data-live-names]": () => namesOf(shown),
    // Only event pages have it, and it makes them wait between updates.
    '[data-island="going-count"]': () => (path === "/" ? [] : [{ dataset: { eventKey: "e" } }]),
  };
  const find = (selector: string) => elements[selector]?.() ?? [];

  async function fetch(_url: string, { signal }: { signal: AbortSignal }) {
    site.reads += 1;
    const { answer } = site;
    if (answer === "offline") throw new TypeError("Failed to fetch");
    if (answer === "silence")
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    const failed = typeof answer === "number";
    return {
      ok: !failed,
      redirected: answer === "redirect",
      text: async () => JSON.stringify(failed || answer === "redirect" ? {} : answer),
    };
  }

  runInContext(
    script,
    createContext({
      setTimeout,
      clearTimeout,
      setInterval,
      performance: { now: () => performance.now() - loadedAt },
      URL,
      Node: { ELEMENT_NODE: 1 },
      Element: class {},
      CustomEvent: class {},
      AbortSignal: {
        timeout(ms: number) {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), ms);
          return controller.signal;
        },
      },
      location: { href: `https://site.example${path}` },
      window: { addEventListener: () => {} },
      document: {
        addEventListener: () => {},
        dispatchEvent: () => true,
        importNode: (node: unknown) => node,
        querySelector: (selector: string) => find(selector)[0] ?? null,
        querySelectorAll: find,
      },
      DOMParser: class {
        parseFromString = (text: string) => ({
          querySelector: (selector: string) =>
            selector === "[data-live-rev]" ? feed("any") : part(JSON.parse(text)),
        });
      },
      WebSocket: class {
        constructor() {
          sockets.push(this);
        }
        message?: (event: { data: string }) => void;
        addEventListener(type: string, listener: () => void) {
          if (type === "message") this.message = listener;
        }
        close() {}
      },
      fetch,
    }),
  );

  const hear = (rev: string) =>
    sockets.at(-1)!.message!({ data: JSON.stringify({ rev, ageMs: 0 }) });
  return {
    shown,
    site,
    hear,
    /** Time passes while the bot posts every 10 seconds and nothing changes. */
    async quiet(ms: number, rev: string) {
      for (let passed = 0; passed < ms; passed += 10_000) {
        hear(rev);
        await vi.advanceTimersByTimeAsync(Math.min(10_000, ms - passed));
      }
    },
  };
}

describe.each(["/", "/e/night"])("names on an open page at %s", (path) => {
  it.each<Failure>([403, 410, 503, "offline", "redirect", "silence"])(
    "leave when an update fails with %s, and only the allowed ones return",
    async (failure) => {
      const { shown, site, hear } = openPage(path, { names: ["ana", "bo"], count: 2 });
      site.answer = failure;
      hear("r2");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shown).toEqual({ names: [], count: 2 });

      site.answer = { names: ["bo"], count: 3 };
      hear("r2");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shown).toEqual({ names: ["bo"], count: 3 });
    },
  );

  it("leave within 40 seconds of a hide that nobody announced", async () => {
    const { shown, site, quiet } = openPage(path, { names: ["ana", "bo"], count: 2 });
    await quiet(5_000, "r1");
    site.answer = { names: ["bo"], count: 2 };
    await quiet(40_000, "r1");
    expect(shown).toEqual({ names: ["bo"], count: 2 });
  });

  it("leave within 40 seconds when the page hears nothing and cannot read", async () => {
    const { shown, site } = openPage(path, { names: ["ana"], count: 1 });
    site.answer = "offline";
    await vi.advanceTimersByTimeAsync(40_000);
    expect(shown).toEqual({ names: [], count: 1 });
  });

  it("cost at most two reads a minute, and none once nobody is named", async () => {
    const named = openPage(path, { names: ["ana"], count: 1 });
    await named.quiet(600_000, "r1");
    expect(named.shown.names).toEqual(["ana"]);
    expect(named.site.reads).toBeGreaterThan(0);
    expect(named.site.reads).toBeLessThanOrEqual(20);

    const counted = openPage(path, { names: [], count: 1 });
    await counted.quiet(600_000, "r1");
    expect(counted.site.reads).toBe(0);
  });

  it("cost no more reads than messages while updates keep failing", async () => {
    const { shown, site, quiet } = openPage(path, { names: ["ana"], count: 1 });
    site.answer = 410;
    await quiet(600_000, "r2");
    expect(shown.names).toEqual([]);
    expect(site.reads).toBeLessThanOrEqual(60);
  });
});
