// Exercise the real GET and loadEventsPage, not a copy of the endpoint.
// Like the admin-load tests, bundle the route without Kit's generated tsconfig.
// Only framework/data boundaries and the deliberately failing renderer are seams.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCalendarPageModel } from "../src/events/page-models.server";
import {
  gameRecoveryFixture,
  renderKitEvents as realRender,
} from "./helpers/calendar-game-recovery";
import { gathering } from "./helpers/calendar-multiday-acceptance";

const modelModule = fileURLToPath(new URL("../src/events/page-models.server.ts", import.meta.url));
const virtualModules = new Map([
  [
    "sveltekit",
    `export function error(status, message) {
      throw new globalThis.__kitEventsEndpoint.HttpError(status, message);
    }`,
  ],
  [
    "workers",
    `export const env = {
      APP_URL: "https://example.test", DISCORD_INVITE_URL: "https://discord.gg/example",
      get IGDB_GAMES_ENABLED() { return globalThis.__kitEventsEndpoint.gamesEnabled; }
    };`,
  ],
  ["db", "export async function dbFor() { return globalThis.__kitEventsEndpoint.db ?? {}; }"],
  [
    "session",
    `export const kitEventsSessionFor = () => async () => null;
     export const kitEventsJourneyFor = () => async (request) =>
       request.headers.get("cookie")?.includes("__Host-two_join_result=pending") ? "added" : null;`,
  ],
  [
    "discord",
    `export const discordEventsSource = () => ({
      upcoming: async () => [], lastReadFailed: () => false
    });`,
  ],
  [
    "model",
    `export { resolveCalendarInput } from ${JSON.stringify(modelModule)};
     export const loadCalendarPageModel = (...args) => globalThis.__kitEventsEndpoint.model(...args);`,
  ],
  [
    "renderer",
    "export const renderEventsHtml = (...args) => globalThis.__kitEventsEndpoint.render(...args);",
  ],
]);

let GET;
let seams;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.body = { message };
  }
}

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../web/src/routes/events/+server.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    tsconfigRaw: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "hono/jsx" } },
    write: false,
    plugins: [
      {
        name: "kit-events-endpoint-test",
        setup(build) {
          const replacements = [
            [/^@sveltejs\/kit$/, "sveltekit"],
            [/^cloudflare:workers$/, "workers"],
            [/src\/admin\/db$/, "db"],
            [/src\/kit-session$/, "session"],
            [/\/events\/discord-transients$/, "discord"],
            [/\/events\/page-models\.server$/, "model"],
            [/lib\/server\/render-events-html$/, "renderer"],
          ];
          for (const [filter, path] of replacements) {
            build.onResolve({ filter }, () => ({ path, namespace: "kit-events-endpoint-test" }));
          }
          build.onLoad({ filter: /.*/, namespace: "kit-events-endpoint-test" }, ({ path }) => ({
            contents: virtualModules.get(path),
            loader: "js",
            resolveDir: fileURLToPath(new URL("..", import.meta.url)),
          }));
        },
      },
    ],
  });
  ({ GET } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  ));
});

beforeEach(() => {
  seams = {
    HttpError,
    model: vi.fn(async ({ input: { q, page } }) => ({
      state: { view: "list", month: "2026-10", q, past: false, page },
      upcoming: page === 2 ? [] : [gathering({ title: "<drill>", proofMarker: "not-public" })],
      past: [],
      zone: "Europe/London",
      now: new Date("2026-10-13T12:00:00Z"),
      totalPages: page === 2 ? 2 : 1,
      emptyState: null,
      robots: undefined,
      discordFailed: false,
      games: [],
      gameFilter: null,
    })),
    render: vi.fn(realRender),
  };
  vi.stubGlobal("__kitEventsEndpoint", seams);
  vi.stubGlobal("fetch", () => {
    throw new Error("Endpoint acceptance tests must not use the network");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function requestEvent(options = {}) {
  const { flash, method = "GET", island, restoredWrite, search = "" } = options;
  const request = new Request(`https://example.test/events${search}`, {
    method,
    headers: {
      ...(flash ? { cookie: "__Host-two_join_result=pending" } : {}),
      ...(island ? { "x-two-island": "events-calendar" } : {}),
    },
  });
  const headers = new Headers();
  const deleteCookie = vi.fn();
  const event = {
    request,
    url: new URL(request.url),
    // The binding threads locals.requestId into the load (the dispatch sets
    // it on the Kit branch); this harness drives the endpoint without the
    // dispatch, so locals carries no id, exactly like a headerless request.
    locals: { restoredWrite },
    cookies: { delete: deleteCookie },
    setHeaders(values) {
      for (const [name, value] of Object.entries(values)) headers.set(name, value);
    },
  };
  return { event, headers, deleteCookie };
}

async function expectUnavailable(event) {
  const failure = await GET(event).then(
    () => null,
    (error) => error,
  );
  // A helper's ordinary Error with status:503 is not a Kit HttpError: Kit
  // would turn that into a 500. Require the framework error boundary too.
  expect(failure).toBeInstanceOf(HttpError);
  expect(failure).toMatchObject({
    status: 503,
    body: { message: "Events temporarily unavailable" },
  });
  // Prove this was a late failure, after the real load read its model.
  expect(seams.model).toHaveBeenCalledOnce();
  expect(seams.render).toHaveBeenCalledOnce();
}

function expectPrivate(headers) {
  expect(headers.get("cache-control")).toBe("private, no-store");
  expect(headers.get("vary")).toBe("Cookie, X-Two-Island");
}

function failRendering() {
  seams.render.mockRejectedValueOnce(new Error("render failed after the model loaded"));
}

describe("Kit events selected-game catalog link", () => {
  it.each([
    { scenario: "unique", search: "?game=chess", slugs: ["chess-classic"], reads: 1, link: true },
    {
      scenario: "fragment",
      search: "?game=Chess",
      slugs: ["chess-classic"],
      reads: 1,
      link: true,
      island: true,
    },
    { scenario: "no match", search: "?game=Chess", slugs: [], reads: 1 },
    {
      scenario: "ambiguous",
      search: "?game=Chess",
      slugs: ["chess-classic", "another-chess"],
      reads: 1,
    },
    { scenario: "unavailable", search: "?game=Chess", reads: 1 },
    {
      scenario: "disabled",
      search: "?game=Chess",
      slugs: ["chess-classic"],
      reads: 0,
      disabled: true,
    },
    { scenario: "unknown filter", search: "?game=Unknown", slugs: ["chess-classic"], reads: 0 },
    { scenario: "unfiltered", search: "", slugs: ["chess-classic"], reads: 0 },
  ])(
    "renders the calendar for a $scenario catalog lookup",
    async ({ search, slugs, reads, link, island, disabled }) => {
      const fixture = gameRecoveryFixture({
        catalogSlugsFor: () => {
          if (!slugs) throw new Error("catalog unavailable");
          return slugs;
        },
      });
      seams.gamesEnabled = disabled ? "false" : "true";
      seams.db = fixture.db;
      seams.model.mockImplementationOnce(loadCalendarPageModel);
      const response = await GET(requestEvent({ search, island }).event);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain('<link rel="canonical" href="https://example.test/events"');
      expect(html).toContain("Chess fixture night");
      expect(html.includes("Go fixture night")).toBe(!search.toLowerCase().includes("chess"));
      expect(html.includes('href="/games/chess-classic"')).toBe(link === true);
      if (!link) expect(html).not.toContain('href="/games/');
      const catalogQueries = fixture.queries.filter(({ sql }) => sql.includes('from "games"'));
      expect(catalogQueries).toHaveLength(reads);
      if (reads) {
        expect(catalogQueries[0].sql).toBe(
          'select "slug" from "games" where ("games"."name" = $1 and "games"."allowlisted" = $2 and "games"."fetched_at" is not null) limit $3',
        );
        expect(catalogQueries[0].params).toEqual(["Chess", true, 2]);
      }
    },
  );
});

describe("Kit events endpoint late-failure contract", () => {
  it("replaces anonymous success-cache headers with private no-store on render failure", async () => {
    const { event, headers, deleteCookie } = requestEvent();
    failRendering();

    await expectUnavailable(event);

    expectPrivate(headers);
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("does not queue a join-flash deletion when rendering fails", async () => {
    const { event, headers, deleteCookie } = requestEvent({ flash: true });
    failRendering();

    await expectUnavailable(event);

    expect(seams.render.mock.calls[0][0]).toMatchObject({ joinResult: "added" });
    expectPrivate(headers);
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("does not queue a join-flash deletion when Response construction fails", async () => {
    const { event, headers, deleteCookie } = requestEvent({ flash: true });
    const construct = vi.fn(() => {
      throw new Error("response construction failed after rendering");
    });
    vi.stubGlobal("Response", new Proxy(Response, { construct }));

    await expectUnavailable(event);

    expect(construct).toHaveBeenCalledOnce();
    const rendered = await seams.render.mock.results[0].value;
    expect(rendered.body).toContain('data-testid="join-result"');
    expectPrivate(headers);
    expect(deleteCookie).not.toHaveBeenCalled();
  });
});

describe("Kit events endpoint flash-consumption controls", () => {
  it("keeps an anonymous successful full GET public and never deletes a flash", async () => {
    const { event, deleteCookie } = requestEvent();

    const response = await GET(event);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("vary")).toBe("Cookie, X-Two-Island");
    const body = await response.text();
    expect(body).toContain('data-testid="events-calendar"');
    expect(body).toMatch(/<nav\b[^>]*class="segments"/);
    expect(body).toContain("&lt;drill");
    expect(body).not.toContain("<drill>");
    expect(body).not.toContain("not-public");
    expect(body).toContain('<link rel="stylesheet" href="/schedule-theme.css"');
    expect(body).toContain('<link rel="stylesheet" href="/kit-events-controls.css"');
    expect(body).toContain('src="/islands/events-calendar.js"');
    expect(body).not.toMatch(/<script\b[^>]*\btype="module"/);
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("consumes the pending flash exactly once on a successful full GET with Host-safe options", async () => {
    const { event, deleteCookie } = requestEvent({ flash: true, restoredWrite: true });

    const response = await GET(event);

    expect(response.status).toBe(200);
    expectPrivate(response.headers);
    const body = await response.text();
    expect(body).toContain('data-testid="events-calendar"');
    expect(body).toContain('data-testid="join-result"');
    expect(body).toMatch(/<main\b[^>]*><div role="status" tabindex="-1" data-testid="auth-error"/);
    expect(deleteCookie.mock.calls).toEqual([
      ["__Host-two_join_result", { path: "/", secure: true, httpOnly: true, sameSite: "lax" }],
    ]);
  });

  it.each([
    { method: "HEAD", island: false },
    { method: "GET", island: true },
    { method: "HEAD", island: true },
  ])("leaves the flash pending on $method with island=$island", async ({ method, island }) => {
    const { event, deleteCookie } = requestEvent({ flash: true, method, island });

    const response = await GET(event);

    expect(response.status).toBe(200);
    expect(seams.render.mock.calls[0][0]).toMatchObject({ joinResult: null });
    expect(await response.text()).not.toContain('data-testid="join-result"');
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("renders an unreadable list fragment with the same swap zones", async () => {
    const { event, deleteCookie } = requestEvent({
      flash: true,
      island: true,
      restoredWrite: true,
      search: "?q=Paged&page=2",
    });
    const body = await (await GET(event)).text();
    expect(body).toContain('data-testid="events-page-unreadable">Events on page 2 can');
    expect(body).toContain('data-testid="events-search-status">Events on page 2 can');
    expect(body).toContain('href="/events?q=Paged" data-testid="events-pager-first"');
    expect(body).not.toContain('data-testid="events-empty-search"');
    expect(body).not.toMatch(/<!doctype|<(?:html|body|main|script)\b/i);
    expect(body).toContain('data-island="events-calendar"');
    const zones = Array.from(body.matchAll(/data-cal-zone="([^"]+)"/g), (match) => match[1]);
    expect(zones).toEqual(["head", "subscribe", "actions", "miss", "content"]);
    const head = body.split('data-cal-zone="head">')[1]?.trimStart();
    expect(head).toMatch(/^<link rel="stylesheet" href="\/kit-events-controls\.css"/);
    expect(body).not.toContain('data-testid="auth-error"');
    expect(body).not.toContain('data-testid="join-result"');
    expect(deleteCookie).not.toHaveBeenCalled();
  });

  it("keeps the query refusal out of the calendar renderer and leaves the flash pending", async () => {
    const query = `must-not-echo-${"x".repeat(256)}`;
    const { event, deleteCookie } = requestEvent({
      flash: true,
      restoredWrite: true,
      search: `?q=${query}`,
    });
    const response = await GET(event);
    const body = await response.text();
    expect(response.headers.get("x-two-events-too-long")).toBe("true");
    expect(body).toContain('role="alert"');
    expect(body).not.toContain(query);
    expect(body).not.toContain('data-testid="events-calendar"');
    expect(body).not.toContain('data-testid="auth-error"');
    expect(seams.model).not.toHaveBeenCalled();
    expect(seams.render.mock.calls[0][0]).toMatchObject({ queryTooLong: true });
    expect(deleteCookie).not.toHaveBeenCalled();
  });
});
