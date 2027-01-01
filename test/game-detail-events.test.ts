import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const ENV_KEY = "__gameDetailEventsEnv";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [game] = catalogPayloads;
const eventRow = (key: string, startsAt: string, endsAt: string, title = `Night ${key}`) => [
  key,
  title,
  startsAt,
  endsAt,
];

type Handler = (sql: string) => Promise<{ rows: unknown[] }> | { rows: unknown[] };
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

function useDb(events: Handler, catalog: Handler = () => ({ rows: [game!.row] })) {
  shared().env.ADMIN_DB = drizzle(async (sql: string, params: unknown[]) => {
    queries.push({ sql, params });
    if (sql.includes('from "events"')) return events(sql);
    return sql.includes("cover_url") ? catalog(sql) : { rows: [] };
  });
}

const isEventsRead = ({ sql }: { sql: string }) => sql.includes('from "events"');

async function runLoad(method = "GET") {
  const url = new URL(`https://next.example.test${game!.path}`);
  return load({
    params: { slug: "example-game" },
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
    { method: "HEAD", linking: "true", countReads: 1, statements: 2 },
  ])(
    "$method with Steam linking $linking uses $countReads Community count subqueries across $statements statements",
    async ({ method, linking, countReads, statements }) => {
      shared().env.STEAM_LINKING_ENABLED = linking;
      const community = { owned: 15 };
      const readsCommunityCounts = (sql: string) =>
        sql.includes("metric IN ('owned', 'played_this_month')");
      useDb(
        () => ({ rows: [] }),
        (sql) => ({
          rows: [{ ...game!.row, community: readsCommunityCounts(sql) ? community : null }],
        }),
      );

      const data = await runLoad(method);

      expect(data.community).toEqual(countReads ? community : null);
      expect(queries).toHaveLength(statements);
      expect(queries.filter(({ sql }) => readsCommunityCounts(sql))).toHaveLength(countReads);
    },
  );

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
