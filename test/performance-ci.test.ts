import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ciOkNeeds, expectedCiOkNeeds } from "./helpers/ci-ok-needs";
import { sql } from "drizzle-orm";
import worker, { fixtureEnvForRequest } from "../ci/lighthouse-worker";
import type { Db } from "../src/db/index";
import { events, rsvps } from "../src/db/admin-schema";
import { getPublicEvent, listHomeUpcoming } from "../src/events/reads";
import { listPublishedFeatured, listVisibleFeatured } from "../src/featured";
import { cachedFeatured } from "../src/home-cache";
import { auditPaths, fixtureKey } from "../ci/lighthouse-paths";

const require = createRequire(import.meta.url);
const config = require("../ci/lighthouserc.cjs").ci;
const qualityBudget = require("../ci/quality-budget.json");
const {
  assertFixtureContent,
  probeFixture,
  startFixture,
  readyPattern,
} = require("../ci/lighthouse-admission.cjs");
const context = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

async function request(path: string, method = "GET") {
  // The wrapper must not trust/inherit even a mistakenly injected live binding.
  return worker.fetch(
    new Request(`http://127.0.0.1:8787${path}`, { method }),
    {
      DATABASE_URL: "postgres://must-not-connect.invalid/forbidden",
      DB: { connectionString: "postgres://must-not-connect.invalid/forbidden" },
      DISCORD_BOT_TOKEN: "must-not-use",
    },
    context,
  );
}

describe("performance CI", () => {
  it("measures all eight real public pages, not error pages or redirects", async () => {
    const outbound = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected outbound fetch"));
    try {
      for (const path of auditPaths) {
        const response = await request(path);
        expect(response.status, path).toBe(200);
        expect(response.headers.get("location"), path).toBeNull();
        expect(response.headers.get("content-type"), path).toContain("text/html");
        const html = await response.text();
        if (["/", "/about", "/faq", "/rules", "/privacy"].includes(path)) {
          // Inline-critical pages carry the stylesheets in a style block
          // instead of a link: the homepage reuses the leaf bundle (hero
          // rules), the leaves carry the content rules.
          expect(html, path).toContain("<style>");
          expect(html, path).toContain(path === "/" ? ".hero h1" : ".content-page");
          expect(html, path).not.toContain('rel="stylesheet"');
        } else {
          expect(html, path).toContain("/styles.css");
        }
        if (path === "/" || path === "/events" || path.startsWith("/e/")) {
          expect(html).toContain("Lighthouse fixture game night");
          expect(html).toContain(fixtureKey);
          expect(html).toContain("Community voice channel");
          expect(html).toContain("3 of 20 going");
          expect(html).toMatch(/<time\b[^>]*datetime="[^"]+"/);
        }
        if (path === "/") {
          expect(html).toContain('data-testid="home-events-list"');
          expect(html).toContain('data-testid="featured-content"');
          expect(html).toContain("Lighthouse fixture community news");
          expect(html).toContain(`href="/e/${fixtureKey}"`);
          expect(html).not.toContain('data-testid="home-events-empty"');
          expect(html).not.toContain('data-state="unavailable"');
          expect(html).not.toContain("Game nights are unavailable right now.");
        }
        if (path === "/events") {
          expect(html).toContain('data-testid="event-card"');
          expect(html).not.toMatch(/data-testid="events-empty-(never|gap|error|search)"/);
        }
        if (path.startsWith("/e/")) {
          expect(html).toContain(
            "A local-only community game night used to measure the real event page.",
          );
          expect(html).toContain('data-testid="event-join-pitch"');
          expect(html).toContain(
            '<h1 data-waitlist-position="">Lighthouse fixture game night</h1>',
          );
        }
        if (path === "/join") expect(html).not.toContain("<iframe");
        const staticHeading = {
          "/faq": "Frequently asked questions",
          "/rules": "House rules",
          "/privacy": "Privacy policy",
        }[path];
        if (staticHeading) expect(html).toMatch(new RegExp(`<h1\\b[^>]*>${staticHeading}</h1>`));
      }
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      outbound.mockRestore();
    }
  });

  it("blocks OAuth, mutations and nonfixture routes", async () => {
    for (const path of [
      "/auth/discord",
      "/auth/discord/callback?code=fixture",
      "/events?q=search",
      "/events?view=calendar",
      "/admin",
      "/events.json",
      "/events.rss",
      "/events.ics",
      "/events/past",
      "/api/agent-events",
      "/csp-reports",
      "/#fragment",
    ]) {
      expect((await request(path)).status, path).toBe(404);
    }
    for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect((await request("/join", method)).status, method).toBe(404);
    }
    expect((await request("/e/01ARZ3NDEKTSV4RRFFQ69G5FAA")).status).toBe(404);
    for (const url of [
      "https://example.invalid/",
      "http://localhost:8787/",
      "https://127.0.0.1:8787/",
      "http://127.0.0.1:8788/",
    ]) {
      expect((await worker.fetch(new Request(url), {}, context)).status, url).toBe(404);
    }
    for (const headers of [
      new Headers({ cookie: "arbitrary-session" }),
      new Headers({ authorization: "Bearer arbitrary" }),
    ]) {
      expect(
        (await worker.fetch(new Request("http://127.0.0.1:8787/", { headers }), {}, context))
          .status,
      ).toBe(404);
    }
  });

  it("supports the real homepage read transactions without SQL transport or shared settings", async () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const db = fixtureEnvForRequest(now.getTime()).ADMIN_DB as Db;
    const [home, featured] = await Promise.all([
      listHomeUpcoming(db, now),
      listVisibleFeatured(db, now),
    ]);
    expect(home).toEqual([
      {
        eventKey: fixtureKey,
        title: "Lighthouse fixture game night",
        game: "Community games",
        organizer_name: "Community host",
        startsAt: new Date("2030-01-08T00:00:00Z"),
        endsAt: new Date("2030-01-08T02:00:00Z"),
        rsvpOpen: true,
        timezone: "Europe/London",
        location: "Community voice channel",
        goingCount: 3,
        goingOccupancy: 3,
        capacity: 20,
      },
    ]);
    expect(featured).toEqual([
      {
        id: 1,
        title: "Lighthouse fixture community news",
        body: "Local community games and upcoming game nights.",
        url: "/events",
        imageUrl: null,
        imageAlt: null,
      },
    ]);
    // Exercise the exact guest-cache base SQL too: visible-only coverage missed
    // the inherited fixture drift and let Lighthouse admit an empty homepage.
    expect(await listPublishedFeatured(db, now)).toEqual(
      featured.map((row) => ({ ...row, startsAt: null, endsAt: null })),
    );
    const env = fixtureEnvForRequest(now.getTime());
    const openDb = vi.fn(async () => env.ADMIN_DB as Db);
    expect(await cachedFeatured(env, openDb, now)).toEqual(featured);
    expect(await cachedFeatured(env, openDb, new Date(now.getTime() + 1))).toEqual(featured);
    expect(openDb).toHaveBeenCalledOnce();
    const failure = new Error("Local callback failed");
    await expect(
      db.transaction(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    // A rejected callback has no mutable state to leak to the next read.
    expect(await listHomeUpcoming(db, now)).toEqual(home);
    await expect(db.transaction((tx) => tx.transaction(async () => undefined))).rejects.toThrow(
      "Unsupported Lighthouse fixture transaction",
    );
    await expect(
      db.transaction(async () => undefined, { accessMode: "read write" }),
    ).rejects.toThrow("Unsupported Lighthouse fixture transaction");
    let escaped!: Pick<Db, "execute">;
    await db.transaction(async (tx) => {
      escaped = tx;
    });
    await expect(
      escaped.execute(
        sql`select set_config('lock_timeout', ${"400ms"}, true), set_config('statement_timeout', ${"400ms"}, true)`,
      ),
    ).rejects.toThrow();
  });

  it.each([
    [
      "session-level settings",
      "select set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
      ["400ms", "400ms"],
    ],
    [
      "unbounded timeout",
      "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
      ["0ms", "0ms"],
    ],
    ["unrelated setting", "select set_config('search_path', $1, true)", ["public"]],
    [
      "mixed timeout budgets",
      "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
      ["400ms", "250ms"],
    ],
    [
      "multi-statement settings",
      "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true); delete from rsvps",
      ["400ms", "400ms"],
    ],
    ["unknown read", 'select "user_id" from "rsvps"', []],
    [
      "write with an allowed-looking substring",
      'delete from "rsvps" where "status" = $1',
      ["going"],
    ],
  ])("fails closed on %s SQL", async (_label, statement, params) => {
    const db = fixtureEnvForRequest(Date.now()).ADMIN_DB as Db;
    // Retain bound parameters while testing complete-statement admission.
    const parts = statement.split(/\$\d+/);
    const query = sql.join(
      parts.flatMap((part, index) =>
        index < params.length ? [sql.raw(part!), sql`${params[index]}`] : [sql.raw(part!)],
      ),
      sql.raw(""),
    );
    await expect(db.transaction((tx) => tx.execute(query))).rejects.toThrow();
  });

  it("refuses transaction-local settings outside a callback, arbitrary event rows and private projections", async () => {
    const db = fixtureEnvForRequest(Date.now()).ADMIN_DB as Db;
    await expect(
      db.execute(
        sql`select set_config('lock_timeout', ${"400ms"}, true), set_config('statement_timeout', ${"400ms"}, true)`,
      ),
    ).rejects.toThrow();
    await expect(getPublicEvent(db, "01ARZ3NDEKTSV4RRFFQ69G5FAA")).rejects.toThrow();
    await expect(db.select().from(events)).rejects.toThrow();
    await expect(db.select({ creator: events.createdBy }).from(events)).rejects.toThrow();
    await expect(db.select({ user: rsvps.userId }).from(rsvps)).rejects.toThrow();
    await expect(db.delete(rsvps)).rejects.toThrow();
    await expect(db.execute(sql`select pg_sleep(1)`)).rejects.toThrow();
  });

  it("admits populated real app content before collection and refuses nonlocal URL sets before fetching", async () => {
    const fetchPage = vi.fn((url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return request(new URL(url).pathname);
    });
    await probeFixture(config.collect.url, fetchPage);
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual(config.collect.url);
    fetchPage.mockClear();
    for (const urls of [
      ["https://example.invalid/"],
      [...config.collect.url, "http://127.0.0.1:8787/admin"],
      config.collect.url.slice(1),
      [...config.collect.url.slice(0, 4), "http://127.0.0.1:8787/about?probe=1"],
      config.collect.url.slice(0, 5),
      config.collect.url.slice(0, 7),
    ]) {
      await expect(probeFixture(urls, fetchPage)).rejects.toThrow(
        "Only the audited local fixture URLs",
      );
    }
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "homepage unavailable fallback",
      "/",
      (html: string) =>
        html.replace(
          /<ul\b[^>]*data-testid="home-events-list"[^>]*>[\s\S]*?<\/ul>/,
          '<div data-testid="home-events-empty" data-state="unavailable">Game nights are unavailable right now.</div>',
        ),
    ],
    [
      "homepage empty list",
      "/",
      (html: string) =>
        html.replace(/(<ul\b[^>]*data-testid="home-events-list"[^>]*>)[\s\S]*?(<\/ul>)/, "$1$2"),
    ],
    [
      "homepage missing aggregate",
      "/",
      (html: string) => html.replace("3 of 20 going", "0 of 20 going"),
    ],
    [
      "homepage missing featured fixture",
      "/",
      (html: string) => html.replace("Lighthouse fixture community news", ""),
    ],
    [
      "calendar absent card",
      "/events",
      (html: string) => html.replace('data-testid="event-card"', 'data-testid="missing-card"'),
    ],
    [
      "calendar empty state",
      "/events",
      (html: string) =>
        html.replace("</main>", '<div data-testid="events-empty-never"></div></main>'),
    ],
    [
      "calendar wrong aggregate",
      "/events",
      (html: string) => html.replace("3 of 20 going", "0 of 20 going"),
    ],
    [
      "detail missing heading despite populated metadata",
      `/e/${fixtureKey}`,
      (html: string) => html.replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/, ""),
    ],
    [
      "detail missing description",
      `/e/${fixtureKey}`,
      (html: string) =>
        html.replaceAll(
          "A local-only community game night used to measure the real event page.",
          "",
        ),
    ],
    [
      "detail wrong aggregate",
      `/e/${fixtureKey}`,
      (html: string) => html.replace("3 of 20 going", "0 of 20 going"),
    ],
    [
      "Detail missing end",
      `/e/${fixtureKey}`,
      (html: string) => {
        // Pin the production count guard via assertFixtureContent: stripping
        // the Ends cell must throw here. Without the count, one in-window
        // start satisfies the remaining checks and a regressed page would be
        // admitted. Complements the owned helper's unit negatives, which run
        // outside the production admission function.
        let seen = 0;
        return html.replace(/<time\b[^>]*datetime="[^"]+"[^>]*>[\s\S]*?<\/time>/g, (match) =>
          ++seen === 2 ? "" : match,
        );
      },
    ],
    [
      "epoch fixture dates",
      "/",
      (html: string) => html.replace(/datetime="[^"]+"/g, 'datetime="1970-01-08T00:00:00.000Z"'),
    ],
    ["missing real app CSS", "/", (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, "")],
    [
      "missing inlined leaf CSS",
      "/rules",
      (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, ""),
    ],
    [
      "external Discord embed",
      "/join",
      (html: string) =>
        html.replace("</main>", '<iframe src="https://discord.com"></iframe></main>'),
    ],
    [
      "static error content",
      "/about",
      (html: string) => html.replace("About Together We Own</h1>", "Unavailable</h1>"),
    ],
    [
      "FAQ error content",
      "/faq",
      (html: string) => html.replace("Frequently asked questions</h1>", "Unavailable</h1>"),
    ],
    [
      "rules error content",
      "/rules",
      (html: string) => html.replace("House rules</h1>", "Unavailable</h1>"),
    ],
    [
      "privacy error content",
      "/privacy",
      (html: string) => html.replace("Privacy policy</h1>", "Unavailable</h1>"),
    ],
  ])("refuses %s even when the route remains HTTP 200", async (_label, path, mutate) => {
    const before = Date.now();
    const response = await request(path);
    const html = await response.text();
    const after = Date.now();
    expect(() => assertFixtureContent(path, response, html, before, after)).not.toThrow();
    expect(() => assertFixtureContent(path, response, mutate(html), before, after)).toThrow();
  });

  describe.each(["/events", `/e/${fixtureKey}`])("production endpoint admission: %s", (path) => {
    const before = Date.parse("2030-01-01T20:00:00.000Z");
    const after = before + 10;
    const start = "2030-01-08T20:00:00.005Z";
    const end = "2030-01-08T22:00:00.005Z";
    let response: Response;
    let html: string;

    beforeAll(async () => {
      const requestedAt = Date.now();
      response = await request(path);
      html = await response.text();
      expect(() =>
        assertFixtureContent(path, response, html, requestedAt, Date.now()),
      ).not.toThrow();
      expect([...html.matchAll(/<time\b[^>]*datetime="([^"]+)"/g)]).toHaveLength(2);
    });

    function withTimes(instants: (string | null)[]) {
      const replacement = instants
        .map((instant) =>
          instant === null
            ? "<time>Endpoint</time>"
            : `<time datetime="${instant}">Endpoint</time>`,
        )
        .join("");
      let seen = 0;
      return html.replace(/<time\b[^>]*>[\s\S]*?<\/time>/g, () =>
        seen++ === 0 ? replacement : "",
      );
    }

    it.each([
      ["2030-01-08T20:00:00.000Z", "2030-01-08T22:00:00.000Z"],
      [start, end],
      ["2030-01-08T20:00:00.010Z", "2030-01-08T22:00:00.010Z"],
    ])("admits the exact two-hour range starting at %s", (startsAt, endsAt) => {
      expect(() =>
        assertFixtureContent(path, response, withTimes([startsAt, endsAt]), before, after),
      ).not.toThrow();
    });

    it.each([
      { name: "missing end", instants: [start] },
      { name: "missing start", instants: [end] },
      { name: "no endpoints", instants: [] },
      { name: "extra endpoint", instants: [start, end, end] },
      { name: "extra in-window start", instants: [start, end, start] },
      { name: "swapped endpoints", instants: [end, start] },
      { name: "duplicate start", instants: [start, start] },
      { name: "duplicate end", instants: [end, end] },
      { name: "malformed start", instants: ["invalid", end] },
      { name: "malformed end", instants: [start, "invalid"] },
      { name: "start without datetime", instants: [null, end] },
      { name: "end without datetime", instants: [start, null] },
      {
        name: "short duration inside normalized window",
        instants: [start, "2030-01-08T22:00:00.004Z"],
      },
      {
        name: "long duration inside normalized window",
        instants: [start, "2030-01-08T22:00:00.006Z"],
      },
      {
        name: "stale range with exact duration",
        instants: ["2030-01-08T19:59:59.999Z", "2030-01-08T21:59:59.999Z"],
      },
      {
        name: "late range with exact duration",
        instants: ["2030-01-08T20:00:00.011Z", "2030-01-08T22:00:00.011Z"],
      },
      {
        name: "start shifted into end window with exact duration",
        instants: [end, "2030-01-09T00:00:00.005Z"],
      },
      {
        name: "module epoch range with exact duration",
        instants: ["1970-01-08T00:00:00.000Z", "1970-01-08T02:00:00.000Z"],
      },
    ])("rejects $name", ({ instants }) => {
      // Controls prove the body remains admissible; only the endpoints change.
      expect(() =>
        assertFixtureContent(path, response, withTimes([start, end]), before, after),
      ).not.toThrow();
      expect(() =>
        assertFixtureContent(path, response, withTimes(instants), before, after),
      ).toThrow();
    });
  });

  it("never normalizes a homepage timestamp into the two-hour end window", async () => {
    const response = await request("/");
    const html = await response.text();
    const before = Date.parse("2030-01-01T20:00:00.000Z");
    const after = before + 10;
    expect([...html.matchAll(/<time\b[^>]*datetime="([^"]+)"/g)]).toHaveLength(1);
    const withStart = html.replace(/datetime="[^"]+"/g, 'datetime="2030-01-08T20:00:00.005Z"');
    const withEnd = html.replace(/datetime="[^"]+"/g, 'datetime="2030-01-08T22:00:00.005Z"');
    expect(() => assertFixtureContent("/", response, withStart, before, after)).not.toThrow();
    expect(() => assertFixtureContent("/", response, withEnd, before, after)).toThrow();
  });

  it("refuses redirects and non-HTML responses before Lighthouse admission", async () => {
    const response = await request("/");
    const html = await response.text();
    for (const badResponse of [
      new Response(html, {
        status: 302,
        headers: { location: "/join", "content-type": "text/html" },
      }),
      new Response(html, { headers: { "content-type": "text/plain" } }),
      { status: 200, redirected: true, headers: response.headers },
    ]) {
      expect(() => assertFixtureContent("/", badResponse, html, Date.now(), Date.now())).toThrow();
    }
  });

  it("withholds the LHCI ready marker until every real page passes, then cleans up once", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const chunks: string[] = [];
    const stopServer = vi.fn();
    const fetchPage = vi.fn((url: string) => request(new URL(url).pathname));
    const running = startFixture(config.collect.url, {
      spawnServer: () => child,
      fetchPage,
      stopServer,
      output: { write: (chunk: string | Buffer) => chunks.push(String(chunk)) },
      errors: { write: vi.fn() },
    });
    child.stdout.emit("data", "[wrangler:info] Ready on http://127.0.0.");
    expect(fetchPage).not.toHaveBeenCalled();
    child.stdout.emit("data", "1:8787\n");
    expect(chunks.join("")).not.toContain(readyPattern);
    await running.admission;
    expect(fetchPage).toHaveBeenCalledTimes(8);
    expect(chunks.join("")).toContain(readyPattern);
    expect(stopServer).not.toHaveBeenCalled();
    running.stop();
    running.stop();
    expect(stopServer).toHaveBeenCalledExactlyOnceWith(child);
  });

  it("kills the local server and never announces readiness for a 200 homepage fallback", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const chunks: string[] = [];
    const stopServer = vi.fn();
    const fetchPage = vi.fn(async (url: string) => {
      const response = await request(new URL(url).pathname);
      const html = (await response.text()).replace(
        'data-testid="home-events-list"',
        'data-testid="home-events-empty"',
      );
      return new Response(html, { headers: response.headers });
    });
    const running = startFixture(config.collect.url, {
      spawnServer: () => child,
      fetchPage,
      stopServer,
      output: { write: (chunk: string | Buffer) => chunks.push(String(chunk)) },
      errors: { write: vi.fn() },
    });
    child.stdout.emit("data", "Ready on http://127.0.0.1:8787\n");
    await expect(running.admission).rejects.toThrow("Homepage fallback");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(chunks.join("")).not.toContain(readyPattern);
    expect(stopServer).toHaveBeenCalledExactlyOnceWith(child);
  });

  it("never publishes late readiness if the server exits during admission", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const chunks: string[] = [];
    const stopServer = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchPage = vi.fn(async (url: string) => {
      await gate;
      return request(new URL(url).pathname);
    });
    const running = startFixture(config.collect.url, {
      spawnServer: () => child,
      fetchPage,
      stopServer,
      output: { write: (chunk: string | Buffer) => chunks.push(String(chunk)) },
      errors: { write: vi.fn() },
    });
    child.stdout.emit("data", "Ready on http://127.0.0.1:8787\n");
    child.emit("exit", 1);
    await expect(running.admission).rejects.toThrow("exited before content admission");
    release();
    await vi.waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(8));
    expect(chunks.join("")).not.toContain(readyPattern);
    expect(stopServer).toHaveBeenCalledExactlyOnceWith(child);
  });

  it("fails closed before LHCI's unchanged 60s warn-and-continue timeout", async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const output = { write: vi.fn() };
      const stopServer = vi.fn();
      const fetchPage = vi.fn();
      const running = startFixture(config.collect.url, {
        spawnServer: () => child,
        fetchPage,
        stopServer,
        output,
        errors: output,
      });
      const rejected = expect(running.admission).rejects.toThrow("content admission exceeded 55s");
      await vi.advanceTimersByTimeAsync(55000);
      await rejected;
      expect(stopServer).toHaveBeenCalledExactlyOnceWith(child);
      expect(fetchPage).not.toHaveBeenCalled();
      expect(output.write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      // Late Wrangler startup cannot admit content after the watchdog failed.
      child.stdout.emit("data", "Ready on http://127.0.0.1:8787\n");
      expect(fetchPage).not.toHaveBeenCalled();
      expect(output.write.mock.calls.flat().join("")).not.toContain(readyPattern);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins legacy public thresholds, median sampling and the phone profile", () => {
    expect(config.collect.url).toEqual(auditPaths.map((path) => `http://127.0.0.1:8787${path}`));
    expect(config.collect.numberOfRuns).toBe(3);
    // The mobile performance category floor is the owner-approved web quality gate (ci/quality-budget.json).
    expect(config.assert.assertions).toEqual({
      "categories:performance": [
        "warn",
        { minScore: qualityBudget.mobilePerformance, aggregationMethod: "median-run" },
      ],
      "largest-contentful-paint": ["warn", { maxNumericValue: 2000, aggregationMethod: "median" }],
      "cumulative-layout-shift": ["warn", { maxNumericValue: 0.1, aggregationMethod: "median" }],
      "server-response-time": ["warn", { maxNumericValue: 600, aggregationMethod: "median" }],
      "total-blocking-time": ["warn", { maxNumericValue: 200, aggregationMethod: "median" }],
      "first-contentful-paint": ["warn", { maxNumericValue: 1800, aggregationMethod: "median" }],
    });
    expect(config.collect.settings.formFactor).toBe("mobile");
    expect(config.collect.settings.screenEmulation).toEqual({
      mobile: true,
      width: 412,
      height: 823,
      deviceScaleFactor: 1.75,
      disabled: false,
    });
    expect(config.collect.settings.throttlingMethod).toBe("simulate");
    expect(config.collect.settings.throttling).toEqual({
      rttMs: 150,
      throughputKbps: 1638.4,
      cpuSlowdownMultiplier: 4,
      requestLatencyMs: 562.5,
      downloadThroughputKbps: 1474.56,
      uploadThroughputKbps: 675,
    });
    expect(config.upload.target).toBe("filesystem");
  });

  it.each([
    ["largest-contentful-paint", 2001],
    ["cumulative-layout-shift", 0.11],
    ["server-response-time", 2285],
  ])("keeps the required check green and records a real LHCI %s warning", (audit, numericValue) => {
    const root = mkdtempSync(
      join(process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir(), "performance-assert-"),
    );
    try {
      const audits = Object.fromEntries(
        Object.keys(config.assert.assertions).map((key) => [key, { numericValue: 0 }]),
      );
      audits[audit] = { numericValue };
      const report = join(root, "report.json");
      // Give categories:performance a passing score so only the intended audit misses.
      const categories = { performance: { score: 1 } };
      writeFileSync(
        report,
        JSON.stringify({ finalUrl: "http://127.0.0.1:8787/events", audits, categories }),
      );
      // Real assertion command and production thresholds; no collection/network.
      const assertion = spawnSync(
        process.execPath,
        [
          resolve("node_modules/.bin/lhci"),
          "assert",
          "--config",
          resolve("ci/lighthouserc.cjs"),
          "--lhr",
          report,
        ],
        { cwd: root, encoding: "utf8" },
      );
      expect(assertion.status, assertion.stdout + assertion.stderr).toBe(0);
      expect(assertion.stdout + assertion.stderr).toContain(audit);
      expect(
        JSON.parse(readFileSync(join(root, ".lighthouseci/assertion-results.json"), "utf8")),
      ).toContainEqual(expect.objectContaining({ auditId: audit, level: "warn", passed: false }));
      const gate = spawnSync(
        process.execPath,
        [
          resolve("ci/require-performance.mjs"),
          assertion.status === 0 ? "success" : "failure",
          "success",
        ],
        { encoding: "utf8" },
      );
      expect(gate.status, gate.stdout + gate.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pins the patched Puppeteer graph only under Lighthouse", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.devDependencies["@lhci/cli"]).toBe("0.16.1");
    // chrome-launcher 1.x drops the rimraf 3 -> glob 7 -> minimatch 3 chain
    // (GHSA-g3hv-75wg-m249); uuid 11.1.1 fixes GHSA-w5hq-g745-h8pq. LHCI only
    // calls Launcher.getInstallations() and uuid.v4(), both unchanged.
    expect(pkg.overrides["@lhci/cli"]).toEqual({
      tmp: "0.2.7",
      "@puppeteer/browsers": "3.2.3",
      "chrome-launcher": "1.2.2",
      uuid: "11.1.1",
    });
    // GHSA-c475-qrg2-pj4r: LHCI's real proxy chain still needs patched FTP.
    expect(pkg.overrides["get-uri"]).toEqual({ "basic-ftp": "6.2.4" });
    expect(pkg.overrides).not.toHaveProperty("basic-ftp");
    // The verified Node floor supports the browser helper's ESM entry point.
    expect(pkg.engines.node).toBe("^22.23.0 || >=24");
    expect(pkg.overrides["lighthouse"]).toEqual({ "puppeteer-core": "25.16.0" });
    // Puppeteer 25 no longer declares proxy-agent. Do not force its obsolete
    // dependency or force Zod 4 into the older BiDi parser's Zod 3 contract.
    expect(pkg.overrides).not.toHaveProperty("puppeteer-core");
    expect(pkg.overrides).not.toHaveProperty("zod");
    // GHSA-67mh-4wv8-2f99: patch only the vulnerable @esbuild-kit copy.
    // A top-level esbuild pin would also replace the esbuild wrangler
    // bundles the production Worker with, so keep it scoped.
    expect(pkg.overrides["@esbuild-kit/core-utils"]).toEqual({ esbuild: "0.28.2" });
    expect(pkg.overrides).not.toHaveProperty("esbuild");
  });

  it("loads the pinned Lighthouse toolchain with patched transitive dependencies", () => {
    // Resolve from each real consumer, not an unrelated hoisted root package.
    const loaded = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { dirname, join } from "node:path";
      import { pathToFileURL } from "node:url";
      const require = createRequire(import.meta.url);
      const lhciRequire = createRequire(require.resolve("@lhci/cli/package.json"));
      assert.equal(require("@lhci/cli/package.json").version, "0.16.1");
      // Retain the patched override if the dependency returns; do not resolve an
      // unrelated hoisted copy when LHCI no longer declares the edge.
      assert.equal(Object.hasOwn(lhciRequire("./package.json").dependencies, "tmp"), false);
      assert.equal(require("./package.json").overrides["@lhci/cli"].tmp, "0.2.7");
      // The overridden chrome-launcher is ESM; the CommonJS LHCI consumer must
      // still load it (require(esm) on the Node floor) and find the API it uses.
      assert.equal(lhciRequire("chrome-launcher/package.json").version, "1.2.2");
      assert.equal(typeof lhciRequire("chrome-launcher").Launcher.getInstallations, "function");
      assert.equal(lhciRequire("uuid/package.json").version, "11.1.1");
      assert.match(lhciRequire("uuid").v4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      // Exercise LHCI 0.16's actual flags-file creation and cleanup without
      // launching Chrome or relying on a hoisted temporary-file package.
      const cwd = process.cwd();
      const scratch = mkdtempSync(join(process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir(), "lhci-flags-"));
      try {
        process.chdir(scratch);
        const Runner = lhciRequire("./src/collect/node-runner.js");
        const { args, cleanupFn } = Runner.computeArgumentsAndCleanup("http://127.0.0.1/", { settings: { formFactor: "mobile" } });
        const flagsPath = args[args.indexOf("--cli-flags-path") + 1];
        try {
          assert.ok(flagsPath.startsWith(join(scratch, ".lighthouseci") + "/"));
          assert.ok(flagsPath.endsWith(".json"));
          assert.equal(JSON.parse(readFileSync(flagsPath, "utf8")).formFactor, "mobile");
          assert.ok(existsSync(flagsPath));
        } finally { cleanupFn(); }
        assert.equal(existsSync(flagsPath), false);
      } finally {
        process.chdir(cwd);
        rmSync(scratch, { recursive: true, force: true });
      }
      const lighthouseRequire = createRequire(lhciRequire.resolve("lighthouse/package.json"));
      assert.equal(lhciRequire("lighthouse/package.json").version, "13.6.0");
      const puppeteer = lighthouseRequire("puppeteer-core/package.json");
      assert.equal(puppeteer.version, "25.16.0");
      assert.equal(puppeteer.dependencies["@puppeteer/browsers"], "3.2.6");
      assert.equal(puppeteer.dependencies["chromium-bidi"], "157.0.8090-0");
      assert.equal(Object.hasOwn(puppeteer.dependencies, "proxy-agent"), false);
      const puppeteerRequire = createRequire(lighthouseRequire.resolve("puppeteer-core/package.json"));
      assert.equal(puppeteerRequire("@puppeteer/browsers/package.json").version, "3.2.6");
      // CJS and ESM consumers must both load the actual overridden toolchain.
      assert.equal(typeof lighthouseRequire("puppeteer-core").connect, "function");
      assert.equal(typeof (await import(pathToFileURL(lighthouseRequire.resolve("puppeteer-core")).href)).connect, "function");
      assert.equal(typeof puppeteerRequire("@puppeteer/browsers").launch, "function");
      assert.equal(typeof (await import(pathToFileURL(puppeteerRequire.resolve("@puppeteer/browsers")).href)).launch, "function");
      assert.equal(typeof (await import(pathToFileURL(lhciRequire.resolve("lighthouse")).href)).default, "function");
      const bidi = puppeteerRequire("chromium-bidi/package.json");
      assert.equal(bidi.version, "157.0.8090-0");
      assert.equal(bidi.dependencies.zod, "^4.6.5");
      const bidiRequire = createRequire(puppeteerRequire.resolve("chromium-bidi/package.json"));
      assert.equal(bidiRequire("zod/package.json").version, "4.6.7");
      // A real parser call catches a superficially clean but incompatible Zod override.
      const parser = await import(pathToFileURL(bidiRequire.resolve(
        "./out/Default/gen/src/protocol-parser/protocol-parser.js")).href);
      const navigation = { context: "fixture-context", url: "https://fixture.invalid/", wait: "complete" };
      assert.deepEqual(parser.BrowsingContext.parseNavigateParams(navigation), navigation);
      for (const invalid of [{ ...navigation, url: 123 }, { url: navigation.url }, { ...navigation, wait: "invalid" }]) {
        assert.throws(() => parser.BrowsingContext.parseNavigateParams(invalid),
          error => error.error === "invalid argument");
      }
      // Only traverse declared dependency edges. Hoisting can make proxy-agent
      // resolvable from Puppeteer even though Puppeteer no longer depends on it.
      let req = lhciRequire;
      for (const name of ["proxy-agent", "pac-proxy-agent", "get-uri"]) {
        assert.equal(typeof req("./package.json").dependencies[name], "string");
        // get-uri 8 does not export its package.json subpath.
        req = createRequire(join(dirname(dirname(req.resolve(name))), "package.json"));
      }
      assert.equal(req("./package.json").version, "8.0.1");
      assert.equal(typeof req("./package.json").dependencies["basic-ftp"], "string");
      assert.equal(req("basic-ftp/package.json").version, "6.2.4");
      assert.equal(typeof req("basic-ftp").Client, "function");
      // The browser helper declares proxy-agent as a peer, not a dependency.
      req = createRequire(puppeteerRequire.resolve("@puppeteer/browsers/package.json"));
      assert.equal(typeof req("./package.json").peerDependencies["proxy-agent"], "string");
      req = createRequire(join(dirname(dirname(req.resolve("proxy-agent"))), "package.json"));
      assert.equal(typeof req("./package.json").dependencies["pac-proxy-agent"], "string");
      req = createRequire(join(dirname(dirname(req.resolve("pac-proxy-agent"))), "package.json"));
      assert.equal(typeof req("./package.json").dependencies["get-uri"], "string");
      // get-uri 8 exposes its entry point but not its package.json subpath.
      req = createRequire(join(dirname(dirname(req.resolve("get-uri"))), "package.json"));
      assert.equal(req("./package.json").version, "8.0.1");
      assert.equal(typeof req("./package.json").dependencies["basic-ftp"], "string");
      assert.equal(req("basic-ftp/package.json").version, "6.2.4");
      assert.equal(typeof req("basic-ftp").Client, "function");
    `,
      ],
      { encoding: "utf8", timeout: 20000 },
    );
    expect(loaded.status, loaded.stdout + loaded.stderr).toBe(0);
  });

  it("wires both performance results into the always-running required ci-ok gate", () => {
    const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const check = workflow.split("\n  check:\n")[1]!.split("\n  bundle-budget:\n")[0]!;
    const ciOk = workflow.split("\n  ci-ok:\n")[1]!;
    const performanceGateMarker = "\n      - name: Performance gate\n";
    const performanceGateIndex = ciOk.indexOf(performanceGateMarker);
    const ciOkBeforePerformanceGate = ciOk.slice(0, performanceGateIndex);
    const performanceGate =
      ciOk.slice(performanceGateIndex + performanceGateMarker.length).split("\n      - name:")[0] ??
      "";
    const performanceGateCondition =
      "always() && (needs.scope.outputs.docs_only != 'true' && needs.scope.outputs.draft != 'true' && needs.scope.outputs.queued != 'true') && (needs.scope.outputs.full == 'true' || needs.scope.outputs.app == 'true')";
    const checkoutStep =
      ciOkBeforePerformanceGate
        .split("\n      - uses: actions/checkout@")[1]
        ?.split("\n      - ")[0] ?? "";
    const setupNodeStep =
      ciOkBeforePerformanceGate
        .split("\n      - uses: actions/setup-node@")[1]
        ?.split("\n      - ")[0] ?? "";

    expect(performanceGateIndex).toBeGreaterThan(-1);
    expect(ciOk).toContain("name: ci-ok");
    expect(ciOkNeeds(ciOk)).toEqual(expectedCiOkNeeds());
    expect(ciOk).toContain("\n    if: ${{ !cancelled() }}\n");
    expect(performanceGate).toContain(`if: ${performanceGateCondition}`);
    expect(performanceGate).toContain(
      "env:\n          LIGHTHOUSE_RESULT: ${{ needs.lighthouse.result }}\n          BUDGET_RESULT: ${{ needs.bundle-budget.result }}",
    );
    expect(performanceGate).toContain(
      'node ci/require-performance.mjs "$LIGHTHOUSE_RESULT" "$BUDGET_RESULT"',
    );
    expect(performanceGate).toContain("SKIP_UI_AUDITS: ${{ needs.scope.outputs.skip_ui_audits }}");
    expect(performanceGate).toContain(
      'if [ "$SKIP_UI_AUDITS" = true ] && [ "$LIGHTHOUSE_RESULT" = skipped ]; then\n            test "$BUDGET_RESULT" = success',
    );
    const gateScript = performanceGate.split("        run: |\n")[1] ?? "";
    expect(gateScript).not.toContain("${{");
    expect(checkoutStep).toContain(`\n        if: ${performanceGateCondition}\n`);
    expect(setupNodeStep).toContain(`\n        if: ${performanceGateCondition}\n`);
    // check does not wait on performance jobs and keeps their gate selftest.
    expect(check).toContain("needs: [scope, dependency-admission]");
    expect(check).toContain("run: node ci/require-performance.mjs --selftest");
    expect(check).toMatch(/run: test "\$DEPENDENCY_ADMISSION_RESULT" = success.*run: npm ci/s);
    expect(ciOk).toContain('run: test "$DEPENDENCY_ADMISSION_RESULT" = success');
  });

  it("uses a standalone local-only Wrangler config", () => {
    const raw = readFileSync(new URL("../ci/wrangler.lighthouse.jsonc", import.meta.url), "utf8");
    const wrangler = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
    expect(wrangler.main).toBe("./lighthouse-worker.ts");
    expect(wrangler.assets.directory).toBe("../public");
    for (const remote of ["hyperdrive", "queues", "routes", "triggers", "vars", "services"]) {
      expect(wrangler).not.toHaveProperty(remote);
    }
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts["dev:lighthouse"]).toContain("--local --ip 127.0.0.1 --port 8787");
    expect(config.collect.startServerCommand).toBe("node ci/lighthouse-admission.cjs");
    expect(config.collect.startServerReadyPattern).toBe(readyPattern);
    expect(config.collect.startServerReadyTimeout).toBe(60000);
  });
});
