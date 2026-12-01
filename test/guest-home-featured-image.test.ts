// Speed-beacon boundary (docs/rum-web-vitals.md): the edge may inject the
// Web Analytics beacon into the guest homepage, and the beacon reports the LCP
// element URL. Real Kit load + compiled Svelte SSR: guests and signed-in
// nonmembers render featured cards without any image; members keep the
// existing image host policy.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import type { KitSession } from "../src/kit-session";

vi.mock("postgres", () => ({
  default: () => {
    throw new Error("no database in guest featured image test");
  },
}));
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRequire = createRequire(join(root, "web/package.json"));
const { compile } = webRequire("svelte/compiler") as {
  compile(source: string, options: Record<string, unknown>): { js: { code: string } };
};
const envKey = "__guestHomeFeaturedImageEnv";
const sharedEnv: Record<string, unknown> = {};
let scratch = "";
let kit: {
  load(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  renderHome(data: Record<string, unknown>): string;
  reset(): void;
};

beforeAll(async () => {
  (globalThis as Record<string, unknown>)[envKey] = sharedEnv;
  scratch = mkdtempSync(join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "guest-image-"));
  const outfile = join(scratch, "bundle.mjs");
  await build({
    stdin: {
      contents: `
        import { render } from "svelte/server";
        import Home from ${JSON.stringify(join(root, "web/src/routes/+page.svelte"))};
        import { env } from "cloudflare:workers";
        import { load as routeLoad } from ${JSON.stringify(join(root, "web/src/routes/+page.server.ts"))};
        import { prepareKitHomePanels } from ${JSON.stringify(join(root, "src/kit-home-panels.ts"))};
        export const load = async (args) => routeLoad({ ...args, locals: { ...args.locals, homePanels: await prepareKitHomePanels(env, args.request) } });
        export { __resetHomeGuestCacheForTests as reset } from ${JSON.stringify(join(root, "src/home-cache.ts"))};
        export const renderHome = data => render(Home, { props: { data } }).body;
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "warning",
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib/") },
    plugins: [
      {
        name: "guest-image-real-kit-ssr",
        setup(plugin) {
          plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "env",
            namespace: "guest-image-fixture",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "guest-image-fixture" }, () => ({
            contents: `export const env = globalThis[${JSON.stringify(envKey)}];`,
            loader: "js",
          }));
          plugin.onLoad({ filter: /\.svelte$/ }, ({ path }) => ({
            contents: compile(readFileSync(path, "utf8"), {
              generate: "server",
              dev: false,
              filename: path,
            }).js.code,
            loader: "js",
            resolveDir: dirname(path),
          }));
        },
      },
    ],
  });
  kit = (await import(pathToFileURL(outfile).href)) as typeof kit;
});
afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[envKey];
});
afterEach(() => kit?.reset());

const APP_URL = "https://next.example.test";
const images = [
  "https://cdn.discordapp.com/attachments/111111111111111111/222222222222222222/board.webp?ex=1&hm=2",
  "/media/123456789012345678/photo.webp",
  "/icons/icon-192.png",
];

async function homeData(imageUrl: string): Promise<Record<string, unknown>> {
  const db = drizzle(async (sql) => {
    if (sql.includes('from "featured_contents"')) {
      const row = [1, "Board night", "Bring a game", null, imageUrl, "A table"];
      const select = sql.slice(0, sql.indexOf('from "featured_contents"'));
      return { rows: [select.includes('"starts_at"') ? [...row, null, null] : row] };
    }
    return { rows: [] };
  }) as unknown as Db;
  Object.assign(db, { transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(db) });
  for (const key of Object.keys(sharedEnv)) delete sharedEnv[key];
  Object.assign(sharedEnv, {
    APP_URL,
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_CLIENT_SECRET: "client-secret",
    DISCORD_GUILD_ID: "guild-id",
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_INVITE_URL: "https://discord.gg/invite",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    ADMIN_DB: db,
    DISCORD_EVENTS: { upcoming: async () => [], lastReadFailed: () => false },
  } as Env);
  const url = new URL(APP_URL);
  return kit.load({
    url,
    request: new Request(url),
    locals: { status: "guest" },
    cookies: { delete() {} },
    setHeaders() {},
  });
}

function featuredCard(html: string): string {
  const cards =
    html.match(/<article\b[^>]*data-testid="featured-item"[^>]*>[\s\S]*?<\/article>/g) ?? [];
  expect(cards).toHaveLength(1);
  expect(cards[0]).toContain("Board night");
  return cards[0]!;
}

const viewer = (member: boolean): KitSession => ({
  userId: "1",
  username: "viewer",
  avatar: null,
  member,
  moderator: false,
});

describe("guest homepage featured images (speed-beacon boundary)", () => {
  it.each(images)("a guest sees the card without any image for %s", async (imageUrl) => {
    const html = kit.renderHome(await homeData(imageUrl));
    expect(featuredCard(html)).not.toMatch(/<img\b/);
    expect(html).not.toContain(imageUrl);
  });

  it.each(images)("a signed-in nonmember sees no featured image for %s", async (imageUrl) => {
    const data = await homeData(imageUrl);
    const html = kit.renderHome({ ...data, session: viewer(false) });
    expect(featuredCard(html)).not.toMatch(/<img\b/);
  });

  it("a member keeps the approved featured image", async () => {
    const data = await homeData(images[0]!);
    const card = featuredCard(kit.renderHome({ ...data, session: viewer(true) }));
    expect(card).toMatch(/<img\b[^>]*class="featured-image"/);
    expect(card).toContain('src="https://cdn.discordapp.com/attachments/');
  });
});
