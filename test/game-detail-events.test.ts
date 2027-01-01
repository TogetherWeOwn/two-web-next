import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { siteApp } from "./helpers/site-app";

const ENV_KEY = "__gameDetailEventsEnv";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [game, deal] = catalogPayloads;
const eventRow = (key: string, startsAt: string, endsAt: string, title = `Night ${key}`) => [
  key,
  title,
  startsAt,
  endsAt,
];

type Handler = (
  sql: string,
  params: unknown[],
) => Promise<{ rows: unknown[] }> | { rows: unknown[] };
type Load = (args: unknown) => Promise<{
  upcomingEvents: unknown[];
  community: unknown;
  jsonLd: string;
}>;
const queries: { sql: string; params: unknown[] }[] = [];
let load: Load;
let scratch = "";

const shared = () =>
  (globalThis as Record<string, unknown>)[ENV_KEY] as { env: Record<string, unknown> };
const readsCommunityCounts = (sql: string) =>
  sql.includes("metric IN ('owned', 'played_this_month')");

function useDb(events: Handler, catalog: Handler = () => ({ rows: [game!.row] })) {
  shared().env.ADMIN_DB = drizzle(async (sql: string, params: unknown[]) => {
    queries.push({ sql, params });
    if (sql.includes('from "events"')) return events(sql, params);
    return sql.includes("cover_url") ? catalog(sql, params) : { rows: [] };
  });
}

const isEventsRead = ({ sql }: { sql: string }) => sql.includes('from "events"');

async function runLoad(method = "GET", slug = "example-game") {
  const url = new URL(`https://next.example.test/games/${slug}`);
  return load({
    params: { slug },
    url,
    locals: { requestId: "r1" },
    request: new Request(url, { method }),
    setHeaders: () => undefined,
  });
}

beforeAll(async () => {
  (globalThis as Record<string, unknown>)[ENV_KEY] = { env: {} };
  scratch = mkdtempSync(join(tmpdir(), "game-detail-events-"));
  const outfile = join(scratch, "load.mjs");
  await build({
    stdin: {
      contents: `export { load } from ${JSON.stringify(join(root, "web/src/routes/games/[slug]/+page.server.ts"))};`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "warning",
    absWorkingDir: root,
    nodePaths: [join(root, "node_modules")],
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "game-detail-events-stubs",
        setup(plugin) {
          plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "workers",
            namespace: "game-detail-events",
          }));
          plugin.onResolve({ filter: /^@sveltejs\/kit$/ }, () => ({
            path: "kit",
            namespace: "game-detail-events",
          }));
          plugin.onLoad({ filter: /^workers$/, namespace: "game-detail-events" }, () => ({
            contents: `export const env = globalThis[${JSON.stringify(ENV_KEY)}].env; export const waitUntil = () => {};`,
            loader: "js",
          }));
          plugin.onLoad({ filter: /^kit$/, namespace: "game-detail-events" }, () => ({
            contents: `export const error = (status, message) => { throw Object.assign(new Error(message), { status }); }; export const redirect = (status, location) => { throw Object.assign(new Error("redirect"), { status, location }); };`,
            loader: "js",
          }));
        },
      },
    ],
  });
  load = ((await import(pathToFileURL(outfile).href)) as { load: Load }).load;
}, 120000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[ENV_KEY];
});

beforeEach(() => {
  queries.length = 0;
  const env = shared().env;
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, {
    APP_URL: "https://next.example.test",
    IGDB_GAMES_ENABLED: "true",
    GAME_RANKS_ENABLED: "true",
  });
});

describe("game page upcoming events read", () => {
  it.each([
    { method: "GET", linking: "false", countReads: 0, statements: 3 },
    { method: "HEAD", linking: "false", countReads: 0, statements: 2 },
    { method: "GET", linking: "true", countReads: 1, statements: 3 },
    { method: "HEAD", linking: "true", countReads: 0, statements: 2 },
  ])(
    "$method with Steam linking $linking uses $countReads Community count subqueries across $statements statements",
    async ({ method, linking, countReads, statements }) => {
      shared().env.STEAM_LINKING_ENABLED = linking;
      const community = { owned: 15 };
      useDb(
        () => ({ rows: [] }),
        (sql) => ({
          rows: [{ ...game!.row, community: readsCommunityCounts(sql) ? community : null }],
        }),
      );

      const data = await runLoad(method);

      expect(queries).toHaveLength(statements);
      expect(queries.filter(({ sql }) => readsCommunityCounts(sql))).toHaveLength(countReads);
      expect(data.community).toEqual(countReads ? community : null);
    },
  );

  it("serves a bodyless HEAD without reading Community counts on the Steam-linking origin", async () => {
    const env = shared().env;
    env.STEAM_LINKING_ENABLED = "true";
    useDb(
      () => ({ rows: [] }),
      (sql) => ({
        rows: [{ ...game!.row, community: readsCommunityCounts(sql) ? { owned: 15 } : null }],
      }),
    );
    const response = await siteApp.request(game!.path, { method: "HEAD" }, env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(queries.filter(({ sql }) => sql.includes("cover_url"))).toHaveLength(1);
    expect(queries.filter(({ sql }) => readsCommunityCounts(sql))).toHaveLength(0);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reads published public columns for the exact catalog name, soonest first, capped at three", async () => {
    useDb(() => ({ rows: [eventRow("e1", "2099-07-04T19:00:00Z", "2099-07-04T21:00:00Z")] }));
    const data = await runLoad();
    expect(data.upcomingEvents).toEqual([
      {
        eventKey: "e1",
        title: "Night e1",
        startsAt: "2099-07-04T19:00:00.000Z",
        endsAt: "2099-07-04T21:00:00.000Z",
      },
    ]);
    const [read] = queries.filter(isEventsRead);
    expect(read!.sql).toContain('"events"."status" = $');
    expect(read!.sql).toMatch(/"events"."game" = \(select "name" from "games"/);
    expect(read!.sql).toMatch(/order by "events"."starts_at" asc/);
    expect(read!.sql).toContain('from "games"');
    expect(read!.params).toContain("example-game");
    expect(read!.params).toContain("published");
    expect(read!.params).toContain(3);
    expect(read!.sql).not.toMatch(/rsvps|"users"|organizer_name|created_by/);
  });

  it("issues the events read beside the catalog read: one extra query, no serial round trip", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    useDb(
      () => ({ rows: [] }),
      async () => {
        await gate;
        return { rows: [game!.row] };
      },
    );
    const pending = runLoad();
    await vi.waitFor(() => {
      expect(queries.some(({ sql }) => sql.includes("cover_url"))).toBe(true);
      expect(queries.filter(isEventsRead)).toHaveLength(1);
    });
    release();
    await pending;
    const events = queries.filter(isEventsRead);
    const rest = queries.filter((query) => !isEventsRead(query));
    expect(events).toHaveLength(1);
    expect(queries).toHaveLength(rest.length + 1);
  });

  it("hides the section when the read fails and leaves JSON-LD unchanged", async () => {
    useDb(() => ({ rows: [eventRow("e1", "2099-07-04T19:00:00Z", "2099-07-04T21:00:00Z")] }));
    const withEvents = await runLoad();
    useDb(() => {
      throw new Error("events down");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failed = await runLoad();
    warn.mockRestore();
    expect(failed.upcomingEvents).toEqual([]);
    expect(failed.jsonLd).toBe(withEvents.jsonLd);
    expect(failed.jsonLd).not.toContain("/e/");
  });
});

describe("game page upcoming events markup", () => {
  const namesakes = [
    {
      slug: "example-game",
      igdbId: 42,
      appId: 420,
      community: null,
      offers: null,
      storeText: "There are no verified offers for this game right now.",
      offerMarkup: 'href="https://store.steampowered.com/app/420/"',
    },
    {
      slug: "example-game-namesake",
      igdbId: 43,
      appId: 421,
      community: { owned: 25 },
      offers: [{ ...deal!.row, slug: "example-game-namesake" }],
      storeText: "Official store offers",
      offerMarkup: 'id="game-prices"',
    },
  ];

  it.each(namesakes)(
    "preserves load and rendered output for $slug when Community counts are omitted",
    async ({ slug, appId, community, offers, storeText, offerMarkup }) => {
      shared().env.DEALS_HUB_ENABLED = "true";
      shared().env.GAME_PRICES_ENABLED = "true";
      useDb(
        () => ({
          rows: [eventRow("shared-night", "2099-07-04T19:00:00Z", "2099-07-04T21:00:00Z")],
        }),
        (sql, params) => {
          const row = namesakes.find((candidate) => params.at(-1) === candidate.slug);
          return {
            rows: row
              ? [
                  {
                    ...game!.row,
                    igdb_id: row.igdbId,
                    steam_app_id: row.appId,
                    offers: row.offers,
                    community: readsCommunityCounts(sql) ? row.community : null,
                  },
                ]
              : [],
          };
        },
      );
      shared().env.STEAM_LINKING_ENABLED = "true";
      const included = await runLoad("GET", slug);
      expect(queries.filter(({ sql }) => readsCommunityCounts(sql))).toHaveLength(1);
      queries.length = 0;
      shared().env.STEAM_LINKING_ENABLED = "false";
      const omitted = await runLoad("GET", slug);
      expect(queries.filter(({ sql }) => readsCommunityCounts(sql))).toHaveLength(0);

      expect(included.community).toEqual(community);
      expect(omitted).toEqual({ ...included, community: null });
      expect(omitted).toMatchObject({
        catalogTitle: "Example Game",
        slug,
        prices: null,
        deals: offers ? [{ slug, amount: 19.99 }] : [],
        ...(offers ? {} : { steamFallbackUrl: `https://store.steampowered.com/app/${appId}/` }),
        upcomingEvents: [{ eventKey: "shared-night" }],
      });

      const { renderPage, cleanup } = await createKitSsrRenderer(
        "web/src/routes/games/[slug]/+page.svelte",
      );
      try {
        const html = renderPage(omitted);
        expect(html).toBe(renderPage({ ...included, community: null }));
        expect(html).toContain(storeText);
        expect(html).toContain(offerMarkup);
        expect(html).toContain('href="/e/shared-night"');
        expect(html).not.toContain("members on Steam");
        const includedHtml = renderPage(included);
        if (community) expect(includedHtml).toContain("25+ members on Steam");
        else expect(includedHtml).toBe(html);
      } finally {
        cleanup();
      }
    },
  );

  it("renders UTC times and event links, and nothing extra without events", async () => {
    const { renderPage, cleanup } = await createKitSsrRenderer(
      "web/src/routes/games/[slug]/+page.svelte",
    );
    try {
      const base = {
        ...game!.expected,
        canonical: `https://example.test${game!.path}`,
        jsonLd: "{}",
      };
      const html = renderPage({
        ...base,
        upcomingEvents: [
          {
            eventKey: "01HZ ABC",
            title: "Example Game night",
            startsAt: "2099-07-04T23:30:00.000Z",
            endsAt: "2099-07-05T01:00:00.000Z",
          },
        ],
      });
      expect(html).toContain('id="game-events"');
      expect(html).toContain('href="/e/01HZ%20ABC"');
      expect(html).toContain("Example Game night");
      expect(html).toContain('datetime="2099-07-04T23:30:00.000Z"');
      expect(html).toMatch(/Jul 4, 2099, 11:30 PM UTC/);
      const empty = renderPage({ ...base, upcomingEvents: [] });
      expect(empty).not.toContain("game-events");
      expect(empty).toContain("/join?source=seo_game_example-game");
    } finally {
      cleanup();
    }
  });
});
