/// <reference types="vite/client" />
// route-inventory: GET /join
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL, URL as NodeURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "./app";
import type { Env } from "../src/env";
import { HOME_JOIN_RESULT_COPY, JOIN_INTRO } from "../src/home-copy";
import { JOIN_START_FAILED_NOTICE } from "../src/join/route-shared";

const APP_URL = "https://next.example.test";
const INVITE_URL = "https://discord.gg/invite";
const GUILD = "326474832151838730";
const WIDGET_URL = `https://discord.com/widget?id=${GUILD}&theme=dark`;

const BANNER_BYTES =
  '<p class="notice" role="status" data-testid="join-start-notice">The Discord approval failed to start — try again below.</p>';
const BANNER_COPY = "The Discord approval failed to start — try again below.";

const env: Env = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: GUILD,
  DISCORD_INVITE_URL: INVITE_URL,
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
  DISCORD_MODERATOR_ROLE_IDS: "1546777856984481792",
};

const BANNER_RE = /<p\b[^>]*data-testid="join-start-notice"[^>]*>([\s\S]*?)<\/p>/;
const BANNER_ALL = /<p\b[^>]*data-testid="join-start-notice"[^>]*>([\s\S]*?)<\/p>/g;

function bannerOuter(html: string): string | null {
  return html.match(BANNER_RE)?.[0] ?? null;
}

function bannerCount(html: string): number {
  return [...html.matchAll(BANNER_ALL)].length;
}

function normalizeBanner(bytes: string): string {
  return bytes.replace(/\s+/g, " ").replace(/>\s+</g, "><").trim();
}

function oneClickHref(html: string): string {
  const tag = html.match(/<a[^>]*data-testid="join-oneclick"[^>]*>/)?.[0];
  expect(tag).not.toBeUndefined();
  const href = tag!.match(/href="([^"]*)"/)?.[1];
  expect(href).not.toBeUndefined();
  return href!.replace(/&amp;/g, "&");
}

const HOSTILE_NOTICES = [
  "bogus",
  "START-FAILED",
  "Start-Failed",
  "start-failed ",
  " start-failed",
  "start_failed",
  "start-failed&next=/evil",
  "<script>alert(1)</script>",
  "null",
  "undefined",
] as const;

describe("GET /join sign-in notice", () => {
  it("renders the exact banner bytes for ?notice=start-failed", async () => {
    expect(JOIN_START_FAILED_NOTICE).toBe("start-failed");
    const res = await app.request("/join?notice=start-failed", {}, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(bannerCount(html)).toBe(1);
    expect(bannerOuter(html)).toBe(BANNER_BYTES);
    expect(html).toContain(BANNER_COPY);
  });

  it("places the banner inside <main> before the join layout", async () => {
    const html = await (await app.request("/join?notice=start-failed", {}, env)).text();
    const main = html.indexOf('<main id="main"');
    const banner = html.indexOf('data-testid="join-start-notice"');
    const layout = html.indexOf('<div class="ember-join');
    expect(main).toBeGreaterThan(-1);
    expect(banner).toBeGreaterThan(main);
    expect(layout).toBeGreaterThan(banner);
  });

  it("keeps ?notice= display-only: the one-click href never carries it", async () => {
    const html = await (await app.request("/join?notice=start-failed", {}, env)).text();
    const href = oneClickHref(html);
    expect(href).toBe("/join/discord");
    expect(href).not.toContain("notice");
    expect(href).not.toContain("start-failed");
  });

  it("renders the plain page with no trace when ?notice= is absent", async () => {
    const html = await (await app.request("/join", {}, env)).text();
    expect(html).not.toContain('data-testid="join-start-notice"');
    expect(html).not.toContain("failed to start");
    expect(html).not.toContain("start-failed");
  });

  it.each([...HOSTILE_NOTICES])(
    "ignores a non-allowlisted notice %s (plain, byte-identical, no echo)",
    async (hostile) => {
      const plain = await (await app.request("/join", {}, env)).text();
      const res = await app.request(`/join?notice=${encodeURIComponent(hostile)}`, {}, env);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('data-testid="join-start-notice"');
      expect(html).not.toContain("failed to start");
      expect(html).not.toContain("alert(1)");
      expect(html).toBe(plain);
    },
  );

  it("ignores an empty ?notice= (plain page)", async () => {
    const plain = await (await app.request("/join", {}, env)).text();
    const html = await (await app.request("/join?notice=", {}, env)).text();
    expect(html).not.toContain('data-testid="join-start-notice"');
    expect(html).toBe(plain);
  });

  it("keeps cache parity: notice vs plain share cache-control and Vary", async () => {
    const noticed = await app.request("/join?notice=start-failed", {}, env);
    const plain = await app.request("/join", {}, env);
    const hostile = await app.request("/join?notice=bogus", {}, env);
    expect(noticed.headers.get("cache-control")).toBe(plain.headers.get("cache-control"));
    expect(hostile.headers.get("cache-control")).toBe(plain.headers.get("cache-control"));
    expect(noticed.headers.get("vary")).toBe("Cookie");
    expect(plain.headers.get("vary")).toBe("Cookie");
    expect(plain.headers.get("cache-control")).toMatch(/^public, max-age=(60|3600)$/);
  });
});

const LOAD_ENV_KEY = "__kitJoinNoticeAcceptanceEnv";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const joinLoadPath = join(root, "web/src/routes/join/+page.server.ts");

type KitJoinLoadArgs = {
  url: URL;
  request: Request;
  cookies: { delete: (name: string, options: Record<string, unknown>) => void };
  setHeaders: (headers: Record<string, string>) => void;
};

type KitJoinLoadData = {
  inviteUrl: string;
  widgetUrl: string | null;
  widgetSnapshot: Record<string, unknown> | null;
  oneClickHref: string;
  appUrl: string;
  joinResult: unknown;
  notice?: string | null;
  [key: string]: unknown;
};

type KitJoinLoad = (args: KitJoinLoadArgs) => Promise<KitJoinLoadData>;

let kitLoad: KitJoinLoad;
let loadScratch = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 429 }));
  (globalThis as Record<string, unknown>)[LOAD_ENV_KEY] = {
    env: { ...env },
    pending: [] as Promise<unknown>[],
    waitUntil: () => {},
  };
  loadScratch = mkdtempSync(join(tmpdir(), "kit-join-notice-acceptance-load-"));
  const outfile = join(loadScratch, "kit-join-notice-load-bundle.mjs");
  await build({
    stdin: {
      contents: `export { load } from ${JSON.stringify(joinLoadPath)};\n`,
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
    plugins: [
      {
        name: "kit-join-notice-acceptance-env",
        setup(plugin) {
          plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "kit-join-notice-acceptance-env",
            namespace: "kit-join-notice-acceptance",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "kit-join-notice-acceptance" }, () => ({
            contents: [
              `export const env = globalThis[${JSON.stringify(LOAD_ENV_KEY)}].env;`,
              `export const waitUntil = globalThis[${JSON.stringify(LOAD_ENV_KEY)}].waitUntil;`,
              ``,
            ].join("\n"),
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = (await import(pathToFileURL(outfile).href)) as unknown as {
    load: KitJoinLoad;
  };
  kitLoad = mod.load;
}, 60000);

afterAll(() => {
  vi.unstubAllGlobals();
  if (loadScratch) rmSync(loadScratch, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[LOAD_ENV_KEY];
});

async function loadJoin(url: string): Promise<{
  data: KitJoinLoadData;
  headers: Record<string, string>;
}> {
  const headers: Record<string, string> = {};
  const data = await kitLoad({
    url: new URL(url, APP_URL),
    request: new Request(new URL(url, APP_URL), { method: "GET" }),
    cookies: { delete: () => {} },
    setHeaders: (values) => Object.assign(headers, values),
  });
  return { data, headers };
}

describe("acceptance: Kit /join load allowlists ?notice=", () => {
  it("?notice=start-failed returns notice=start-failed", async () => {
    const { data } = await loadJoin("/join?notice=start-failed");
    expect(data.notice ?? null).toBe("start-failed");
  });

  it("absent ?notice= returns no notice", async () => {
    const { data } = await loadJoin("/join");
    expect(data.notice ?? null).toBeNull();
  });

  it.each([...HOSTILE_NOTICES])("hostile ?notice=%s returns no notice", async (hostile) => {
    const { data } = await loadJoin(`/join?notice=${encodeURIComponent(hostile)}`);
    expect(data.notice ?? null).toBeNull();
    expect(JSON.stringify(data)).not.toContain(JSON.stringify(hostile));
  });

  it("empty ?notice= returns no notice", async () => {
    const { data } = await loadJoin("/join?notice=");
    expect(data.notice ?? null).toBeNull();
  });

  it("keeps ?notice= display-only: the one-click href never carries it", async () => {
    const { data } = await loadJoin("/join?notice=start-failed");
    expect(data.oneClickHref).toBe("/join/discord");
    expect(data.oneClickHref).not.toContain("notice");
  });

  it("keeps cache parity: notice vs plain share cache-control and Vary", async () => {
    const noticed = await loadJoin("/join?notice=start-failed");
    const plain = await loadJoin("/join");
    expect(noticed.headers["cache-control"]).toBe(plain.headers["cache-control"]);
    expect(plain.headers["vary"]).toBe("Cookie");
    expect(plain.headers["cache-control"]).toMatch(/^public, max-age=(60|3600)$/);
  });
});

const { renderPage: renderKitJoin, cleanup } = await createKitSsrRenderer(
  "web/src/routes/join/+page.svelte",
);
afterAll(cleanup);

function joinBaseData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inviteUrl: INVITE_URL,
    widgetUrl: null,
    widgetSnapshot: null,
    oneClickHref: "/join/discord",
    appUrl: APP_URL,
    joinResult: null,
    joinCopy: { HOME_JOIN_RESULT_COPY, JOIN_INTRO },
    notice: null,
    ...overrides,
  };
}

describe("acceptance: Kit /join renders the banner", () => {
  it("notice=start-failed renders one banner with the expected text", () => {
    const html = renderKitJoin(joinBaseData({ notice: "start-failed" }));
    expect(bannerCount(html)).toBe(1);
    expect(html).toContain(BANNER_COPY);
    const kit = bannerOuter(html);
    expect(kit).not.toBeNull();
    expect(kit).toContain('data-testid="join-start-notice"');
    expect(kit).toContain('role="status"');
  });

  it("Kit banner bytes match the served page (whitespace-normalized)", () => {
    const html = renderKitJoin(joinBaseData({ notice: "start-failed" }));
    const kit = bannerOuter(html);
    expect(kit).not.toBeNull();
    expect(normalizeBanner(kit!)).toBe(normalizeBanner(BANNER_BYTES));
  });

  it("the banner sits inside <main> before the join layout", () => {
    const html = renderKitJoin(joinBaseData({ notice: "start-failed" }));
    const main = html.indexOf("<main");
    const banner = html.indexOf('data-testid="join-start-notice"');
    const layout = html.indexOf('id="join-heading"');
    expect(main).toBeGreaterThan(-1);
    expect(banner).toBeGreaterThan(main);
    expect(layout).toBeGreaterThan(banner);
  });

  it("plain notice=null renders no banner and no trace", () => {
    const html = renderKitJoin(joinBaseData({ notice: null }));
    expect(html).not.toContain('data-testid="join-start-notice"');
    expect(html).not.toContain("failed to start");
    expect(html).not.toContain("start-failed");
  });

  it("integration: load ?notice=start-failed then render shows the banner", async () => {
    const { data } = await loadJoin("/join?notice=start-failed");
    const html = renderKitJoin({ ...joinBaseData(), ...data });
    expect(bannerCount(html)).toBe(1);
    expect(html).toContain(BANNER_COPY);
  });

  it.each([...HOSTILE_NOTICES])(
    "integration: load ?notice=%s then render shows no banner",
    async (hostile) => {
      const { data } = await loadJoin(`/join?notice=${encodeURIComponent(hostile)}`);
      const html = renderKitJoin({ ...joinBaseData(), ...data });
      expect(html).not.toContain('data-testid="join-start-notice"');
      expect(html).not.toContain("failed to start");
    },
  );
});

describe("acceptance: /join cache parity", () => {
  it("the page keeps the cache policy from the load function", async () => {
    const servedNoticed = await app.request("/join?notice=start-failed", {}, env);
    const servedPlain = await app.request("/join", {}, env);
    const kitNoticed = await loadJoin("/join?notice=start-failed");
    const kitPlain = await loadJoin("/join");
    expect(servedNoticed.headers.get("cache-control")).toBe(
      servedPlain.headers.get("cache-control"),
    );
    expect(kitNoticed.headers["cache-control"]).toBe(kitPlain.headers["cache-control"]);
    expect(kitPlain.headers["cache-control"]).toBe(servedPlain.headers.get("cache-control"));
    expect(kitPlain.headers["vary"]).toBe("Cookie");
  });
});

describe("acceptance: /join no-JS contract", () => {
  it("Kit join stays server-rendered", () => {
    const load = readFileSync(
      new NodeURL("../web/src/routes/join/+page.server.ts", import.meta.url),
      "utf8",
    );
    expect(load).toContain("export const csr = false");
  });

  it("the raw response contains the banner before any JavaScript runs", async () => {
    const html = await (await app.request("/join?notice=start-failed", {}, env)).text();
    expect(bannerCount(html)).toBe(1);
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    for (const tag of scripts) {
      expect(tag).toContain("/islands/join-widget.js");
      expect(tag).toContain("defer");
    }
    expect(oneClickHref(html)).toBe("/join/discord");
  });

  it("Kit SSR carries no scripts without a widget, only the facade with one", () => {
    const bare = renderKitJoin(joinBaseData({ widgetUrl: null, widgetSnapshot: null }));
    expect(bare).not.toContain("<script");
    const withWidget = renderKitJoin(joinBaseData({ widgetUrl: WIDGET_URL, widgetSnapshot: null }));
    const scripts = [...withWidget.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("/islands/join-widget.js");
    expect(scripts[0]).toContain("defer");
  });
});
