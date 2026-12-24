// route-inventory: GET /hotzones
// route-inventory: GET /hotzones/:signal
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Hono } from "hono";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { Db } from "../src/db/index";
import { emptyGrid } from "../src/hotzones/aggregates";
import { GAMES_NOT_MEASURED } from "../src/hotzones/games";
import { renderHotzoneGrid } from "../src/hotzones/pages";
import { registerHotzoneRoutes } from "../src/hotzones/routes";
import { loadHotzonesIndexData } from "../src/kit-hotzones";
import type { Sql } from "../src/sessions";
import type { EnvWithThrottle } from "../src/throttle";

const APP_URL = "https://next.example.test";
const IP = "192.0.2.24";
const SIGNALS = ["joins", "voice", "games"] as const;
const SEASONS = ["2026", "2026-09", "2026-Q3", "0099"] as const;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRequire = createRequire(join(root, "web/package.json"));
const { compile } = webRequire("svelte/compiler") as {
  compile: (source: string, opts: Record<string, unknown>) => { js: { code: string } };
};
type RenderKit = (signal: string | null, data: Record<string, unknown>) => string;
let renderKit: RenderKit;
let kitCss = "";

beforeAll(async () => {
  const styles: string[] = [];
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { render } from "svelte/server";
        import "./web/src/lib/site-header.css";
        import Index from "./web/src/routes/hotzones/+page.svelte";
        import Signal from "./web/src/routes/hotzones/[signal]/+page.svelte";
        export function renderKit(signal, data) {
          return render(signal ? Signal : Index, { props: { data } }).body;
        }
      `,
      resolveDir: root,
      loader: "js",
    },
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    tsconfigRaw: { compilerOptions: {} },
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib") },
    plugins: [
      {
        name: "kit-season-continuity-ssr",
        setup(plugin) {
          plugin.onLoad({ filter: /\.css$/ }, ({ path }) => {
            styles.push(readFileSync(path, "utf8"));
            return { contents: "", loader: "js" };
          });
          plugin.onLoad({ filter: /\.svelte$/ }, ({ path }) => {
            const { js } = compile(readFileSync(path, "utf8"), {
              generate: "server",
              dev: false,
              filename: path,
            });
            return { contents: js.code, loader: "js", resolveDir: dirname(path) };
          });
        },
      },
    ],
  });
  kitCss = styles.join("\n");
  expect(kitCss).toContain(readFileSync(join(root, "web/src/lib/site-header.css"), "utf8"));
  const kit = (await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0]!.text).toString("base64")}`
  )) as { renderKit: RenderKit };
  renderKit = (signal, data) =>
    `<style data-kit-imported-css>${kitCss}</style>${kit.renderKit(signal, data)}`;
});

function fixture() {
  let now = Date.now();
  const hits: { bucket: string; at: number }[] = [];
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = strings.join("?");
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (statement.includes("SELECT count(*)")) {
        const rows = hits.filter((hit) => hit.bucket === values[0] && hit.at > now - 60_000);
        return [
          {
            n: rows.length,
            wait: rows.length ? Math.ceil((rows[0]!.at + 60_000 - now) / 1000) : 1,
          },
        ];
      }
      if (statement.includes("INSERT INTO web_throttle_hits")) {
        hits.push({ bucket: String(values[0]), at: now });
        return [];
      }
      if (statement.includes("DELETE FROM web_throttle_hits")) return [];
      throw new Error("Unexpected throttle statement");
    },
    {
      begin: (run: (tx: Sql) => Promise<unknown>) => run(sql as unknown as Sql),
      unsafe: async () => [],
    },
  );
  const whereResult = Object.assign(Promise.resolve([{ n: 0 }]), {
    groupBy: async () => [],
  });
  const fakeTx = {
    execute: async () => [],
    select: () => ({
      from: () => ({
        where: () => whereResult,
        leftJoin: () => ({ where: () => whereResult }),
      }),
    }),
    insert: () => ({ values: async () => [] }),
  };
  const fakeDb = {
    transaction: async (run: (tx: typeof fakeTx) => Promise<unknown>) => run(fakeTx),
  } as unknown as Db;
  const app = new Hono<{ Bindings: Env }>();
  registerHotzoneRoutes(app);
  const env = {
    APP_URL,
    THROTTLE_STORE: async () => sql as unknown as Sql,
    get ADMIN_DB() {
      return fakeDb;
    },
  } as unknown as EnvWithThrottle;
  const request = (path: string) => app.request(path, { headers: { "cf-connecting-ip": IP } }, env);
  return { request };
}

const hotzoneHrefs = (html: string) =>
  [...html.matchAll(/href="(\/hotzones[^"]*)"/g)].map((m) => m[1]!);

const stripPeriodPicker = (html: string) =>
  html.replace(
    /<section\b[^>]*aria-labelledby="hotzone-period-heading"[^>]*>[\s\S]*?<\/section>/g,
    "",
  );

const continuityHrefs = (html: string) => hotzoneHrefs(stripPeriodPicker(html));

const captions = (html: string) =>
  [...html.matchAll(/<caption>([^<]+)<\/caption>/g)].map((m) => m[1]!);

function kitFixture(signal: string | null, season: string) {
  const cells = emptyGrid();
  const gridHtml = renderHotzoneGrid(cells, `Activity for season ${season}`);
  return {
    appUrl: APP_URL,
    season,
    signal,
    joins: cells,
    total: 0,
    joinsTotal: 0,
    eventCount: 0,
    retentionNote: null,
    gridHtml,
    joinsHtml: gridHtml,
    voiceHtml: "<p>Voice activity is unavailable right now.</p>",
  };
}

describe("hot-zone season continuity (Hono index links)", () => {
  it.each([...SEASONS])("index keeps ?season=%s on nav and heading links", async (season) => {
    const { request } = fixture();
    const res = await request(`/hotzones?season=${season}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const signal of SIGNALS) {
      const href = `/hotzones/${signal}?season=${season}`;
      expect(html.split(`href="${href}"`).length - 1, href).toBe(2);
    }
    for (const href of continuityHrefs(html)) {
      expect(href, `index link ${href}`).toContain(`season=${season}`);
    }
  });

  it("index stays canonical with no query when season is absent", async () => {
    const { request } = fixture();
    const html = await (await request("/hotzones")).text();
    for (const signal of SIGNALS) expect(html).toContain(`href="/hotzones/${signal}"`);
    expect(stripPeriodPicker(html)).not.toContain("?season=");
    expect(continuityHrefs(html)).not.toHaveLength(0);
  });

  it("index stays canonical with no ?season=all when season is all", async () => {
    const { request } = fixture();
    const html = await (await request("/hotzones?season=all")).text();
    for (const signal of SIGNALS) expect(html).toContain(`href="/hotzones/${signal}"`);
    expect(stripPeriodPicker(html)).not.toContain("?season=");
  });
});

describe("hot-zone season continuity (Hono signal links)", () => {
  const cases = SIGNALS.flatMap((signal) => SEASONS.map((season) => ({ signal, season })));

  it.each(cases)(
    "…/$signal keeps ?season=$season on back and switch links",
    async ({ signal, season }) => {
      const { request } = fixture();
      const res = await request(`/hotzones/${signal}?season=${season}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`href="/hotzones?season=${season}"`);
      for (const other of SIGNALS) {
        expect(html).toContain(`href="/hotzones/${other}?season=${season}"`);
      }
      for (const href of continuityHrefs(html)) {
        expect(href, `${signal} link ${href}`).toContain(`season=${season}`);
      }
    },
  );

  it.each([...SIGNALS])(
    "…/%s stays canonical with no query when season is absent",
    async (signal) => {
      const { request } = fixture();
      const html = await (await request(`/hotzones/${signal}`)).text();
      expect(html).toContain('href="/hotzones"');
      expect(stripPeriodPicker(html)).not.toContain("?season=");
    },
  );

  it.each([...SIGNALS])(
    "…/%s stays canonical with no ?season=all when season is all",
    async (signal) => {
      const { request } = fixture();
      const html = await (await request(`/hotzones/${signal}?season=all`)).text();
      expect(html).toContain('href="/hotzones"');
      expect(stripPeriodPicker(html)).not.toContain("?season=");
    },
  );
});

describe("hot-zone season continuity (Kit index + signal links)", () => {
  it("applies the imported Kit CSS to the rendered fixture", () => {
    const html = renderKit(null, kitFixture(null, "2026"));
    expect(html).toContain(readFileSync(join(root, "web/src/lib/site-header.css"), "utf8"));
  });

  it.each([...SEASONS])("Kit index keeps ?season=%s on nav and heading links", (season) => {
    const html = renderKit(null, kitFixture(null, season));
    for (const signal of SIGNALS) {
      const href = `/hotzones/${signal}?season=${season}`;
      expect(html.split(`href="${href}"`).length - 1, href).toBe(2);
    }
    for (const href of continuityHrefs(html)) {
      expect(href, `Kit index link ${href}`).toContain(`season=${season}`);
    }
  });

  it("Kit index stays canonical with no query when season is absent or all", () => {
    for (const season of ["all"] as const) {
      const html = renderKit(null, kitFixture(null, season));
      for (const signal of SIGNALS) expect(html).toContain(`href="/hotzones/${signal}"`);
      expect(stripPeriodPicker(html)).not.toContain("?season=");
    }
  });

  const cases = SIGNALS.flatMap((signal) => SEASONS.map((season) => ({ signal, season })));

  it.each(cases)(
    "Kit …/$signal keeps ?season=$season on back and switch links",
    ({ signal, season }) => {
      const html = renderKit(signal, kitFixture(signal, season));
      expect(html).toContain(`href="/hotzones?season=${season}"`);
      for (const other of SIGNALS) {
        expect(html).toContain(`href="/hotzones/${other}?season=${season}"`);
      }
      for (const href of continuityHrefs(html)) {
        expect(href, `Kit ${signal} link ${href}`).toContain(`season=${season}`);
      }
    },
  );

  it.each([...SIGNALS])("Kit …/%s stays canonical with no query when season is all", (signal) => {
    const html = renderKit(signal, kitFixture(signal, "all"));
    expect(html).toContain('href="/hotzones"');
    expect(stripPeriodPicker(html)).not.toContain("?season=");
  });
});

describe("hot zones without a source show no numbers", () => {
  it.each([...SEASONS])("Hono shows only the joins grid for season %s", async (season) => {
    const { request } = fixture();
    const index = await (await request(`/hotzones?season=${season}`)).text();
    expect(captions(index)).toEqual([`Join activity for season ${season} (hours in UTC)`]);
    expect(index).toContain("Voice activity is unavailable right now.");
    expect(index).toContain(GAMES_NOT_MEASURED);
    for (const signal of ["voice", "games"]) {
      const page = await (await request(`/hotzones/${signal}?season=${season}`)).text();
      expect(captions(page), signal).toEqual([]);
    }
  });

  it.each([...SEASONS])("Kit shows only the joins grid for season %s", (season) => {
    const index = renderKit(null, kitFixture(null, season));
    expect(captions(index)).toHaveLength(1);
    expect(index).toContain(GAMES_NOT_MEASURED);
    expect(captions(renderKit("voice", kitFixture("voice", season)))).toEqual([]);
    expect(renderKit("games", kitFixture("games", season))).toContain(GAMES_NOT_MEASURED);
    expect(renderKit("joins", kitFixture("joins", season))).toContain(
      `Join activity for season ${season}`,
    );
  });
});

describe("hot-zone continuity controls (cache, grammar, privacy)", () => {
  it.each(["all", "2026", "2026-09", "2026-Q3", "0099"])(
    "still renders ?season=%s as a cached 200 board",
    async (season) => {
      const { request } = fixture();
      const res = await request(`/hotzones?season=${season}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(res.headers.get("vary")).toBe("Cookie");
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("<table");
    },
  );

  it("keeps Kit loads serving a selected season with the public cache policy", async () => {
    const setHeaders = vi.fn();
    const data = await loadHotzonesIndexData({
      env: { APP_URL } as never,
      seasonParam: "2026-09",
      setHeaders,
      dbForFn: async () => null,
      loadJoinsGridFn: async () => ({ cells: emptyGrid(), total: 0, eventCount: 0 }),
      readVoiceHoursFn: async () => ({ state: "counting" }),
      recordBoardViewFn: async () => {},
    });
    expect(data.season).toBe("2026-09");
    expect(setHeaders).toHaveBeenCalledWith({
      "cache-control": "public, max-age=300",
      vary: "Cookie",
    });
  });

  it.each(["presence", "2026-13", "2026-Q5", ""])(
    "still rejects ?season=%j with 400",
    async (season) => {
      const { request } = fixture();
      const res = await request(`/hotzones?season=${encodeURIComponent(season)}`);
      expect(res.status).toBe(400);
    },
  );

  it("still answers an unknown signal with 404", async () => {
    const { request } = fixture();
    expect((await request("/hotzones/bogus?season=2026")).status).toBe(404);
  });

  it("keeps grids aggregate-only with no per-user strings", async () => {
    const { request } = fixture();
    for (const path of ["/hotzones?season=2026-09", "/hotzones/voice?season=2026-09"]) {
      const html = await (await request(path)).text();
      expect(html).not.toMatch(/20\d\d-\d\d-\d\dT\d\d:/);
      expect(html).not.toContain("discord_id");
      expect(html).not.toContain("created_at");
    }
  });
});
