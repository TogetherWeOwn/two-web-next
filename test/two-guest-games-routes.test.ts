import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "hono";
import { startDiscordLogin } from "../src/auth/discord-login";
import { completeDiscordLogin } from "../src/auth/routes";
import { signOut } from "../src/auth/sign-out";
import type { Env } from "../src/env";
import type { AccountGameLists, GameListKind } from "../src/games/account-lists";
import type { GuestCopyAccount, GuestGame } from "../src/games/guest-games";
import { kitGuestGamesFamily } from "../src/games/guest-games-route";
import { offerKey } from "../src/games/offer-selection";
import { resolveRequestSession } from "../src/kit-session";
import { dispatchHookRequest } from "../src/route-ownership";
import { createMemorySessionStore, type SessionStore } from "../src/sessions";
import examples from "./fixtures/two/examples.json";
import { htmlText as text } from "./helpers/html-text";
import { withA1Identity } from "./helpers/a1-identity";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

// W5 on the real routes: a visitor saves editions in this browser's cookie, and an account
// gets them only when its member accepts the copy on /profile.
const KEY = "__twoGuestGameRoutes";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = "https://web.example.test";
const API = "https://gda.example.test";
const MEMBER = "100000000000000501";
const SESSION = "__Host-two_session";

const recorded = new Map(
  readFileSync(join(root, "test/fixtures/two/a2-noon-prices.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { path: string; body: unknown })
    .map(({ path, body }) => [path, body]),
);
const games = examples.games.map((game, i) => ({ ...game, igdbId: 9001 + i }));
const caseOf = (name: string) => {
  const s = examples.match.find((m) => m.case === name);
  const game = games.find((g) => g.id === s?.gameId);
  if (!s || !game) throw new Error(`missing case ${name}`);
  return { ...s, slug: game.slug, path: `/games/${game.slug}?offer=${offerKey(s)}&region=us` };
};
const [A, B, E] = [caseOf("A"), caseOf("B"), caseOf("E")];

async function gameDataApi(input: string | URL | Request): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const lookup = /^\/v1\/games\/external\/igdb\/(\d+)$/.exec(url.pathname)?.[1];
  const game = games.find((g) => String(g.igdbId) === lookup);
  if (game) {
    const { id, slug, name, igdbId } = game;
    return Response.json({
      data: { id, slug, external_ids: { igdb: [String(igdbId)] }, display: { name } },
    });
  }
  const body = recorded.get(`${url.pathname}${url.search}`);
  return body ? Response.json(withA1Identity(body)) : new Response(null, { status: 404 });
}

const db = drizzle(async (sql: string, params: unknown[]) => {
  const game = games.find((g) => params.includes(g.slug));
  if (!game || !sql.includes("cover_url")) return { rows: [] };
  return {
    rows: [
      {
        igdb_id: game.igdbId,
        name: game.name,
        summary: null,
        cover_url: null,
        platforms: [],
        genres: [],
        release_date: null,
        stale: false,
        details: null,
        related: [],
        offers: [],
        steam_app_id: null,
      },
    ],
  };
});

/** A simulated account store with the real one's key: one row per (member, game). */
function simulatedAccount(members: string[]) {
  const users = new Set(members);
  const rows = new Map<string, { memberId: string; igdbId: number; list: GameListKind }>();
  const calls: unknown[][] = [];
  const byId = (id: number) => games.find((g) => g.igdbId === id);
  const lists = (memberId: string): Pick<AccountGameLists, GameListKind | "hidden"> => {
    const mine = [...rows.values()].filter((r) => r.memberId === memberId);
    const on = (list: GameListKind) =>
      mine.flatMap((r) => {
        const g = r.list === list && byId(r.igdbId);
        return g ? [{ igdbId: g.igdbId, slug: g.slug, name: g.name }] : [];
      });
    return { wishlist: on("wishlist"), ignored: on("ignored"), hidden: [] };
  };
  const account: GuestCopyAccount = {
    read: async (memberId) => (calls.push(["read", memberId]), lists(memberId)),
    find: async (slug) => (
      calls.push(["find", slug]), games.find((g) => g.slug === slug)?.igdbId ?? null
    ),
    add: async (memberId, igdbId) => {
      calls.push(["add", memberId, igdbId]);
      if (!users.has(memberId) || !byId(igdbId)) return "refused";
      if (rows.has(`${memberId}:${igdbId}`)) return "kept";
      rows.set(`${memberId}:${igdbId}`, { memberId, igdbId, list: "wishlist" });
      return "added";
    },
  };
  const add = (memberId: string, slug: string, list: GameListKind) => {
    const g = games.find((game) => game.slug === slug);
    if (g) rows.set(`${memberId}:${g.igdbId}`, { memberId, igdbId: g.igdbId, list });
  };
  const state = () => ({
    users: [...users].sort(),
    rows: [...rows.values()].sort((a, b) => a.igdbId - b.igdbId),
  });
  const ownerGames = (memberId: string) => ({
    lists: { ...lists(memberId), owned: [], alerts: {}, unpriced: [] },
    notSaved: false,
    alertsEnabled: false,
    emailEnabled: false,
    emailStatus: "off",
  });
  return { account, calls, add, state, ownerGames };
}

type Sim = ReturnType<typeof simulatedAccount>;
type Load = (event: unknown) => Promise<Record<string, unknown>>;
type Post = (event: { request: Request }) => Promise<Response>;
const seams: { env: Record<string, unknown>; sim?: Sim; sessions?: SessionStore } = { env: {} };
let loadGame: Load;
let loadProfile: Load;
let post: Post;
let renderGame: RenderPage;
let renderProfile: RenderPage;
const cleanups: Array<() => void> = [];
const views = process.env.W5_PAGE_VIEWS_DIR;
const sums: string[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>)[KEY] = seams;
  const scratch = mkdtempSync(join(tmpdir(), "two-guest-game-routes-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const route = (path: string) => JSON.stringify(join(root, "web/src/routes", path));
  const real = (path: string) => JSON.stringify(join(root, path));
  const stubs: [RegExp, string][] = [
    [
      /^cloudflare:workers$/,
      `export const env = globalThis.${KEY}.env; export const waitUntil = () => {};`,
    ],
    [
      /^@sveltejs\/kit$/,
      `export const error = (status, message) => { throw Object.assign(new Error(message), { status }); };
       export const redirect = (status, location) => { throw Object.assign(new Error(location), { status, location }); };`,
    ],
    [
      /\/src\/steam\/routes$/,
      "export const steamLinkingOrigin = () => null; export const steamNotices = {};",
    ],
    [
      /\/src\/steam\/sync$/,
      "export const steamSyncEnabled = (e) => e.STEAM_LINKING_ENABLED === 'true';",
    ],
    [
      /\/src\/games\/owner-games$/,
      `export const ownerGamesFor = async (env, id) => globalThis.${KEY}.sim.ownerGames(id);`,
    ],
    [
      /\/src\/profiles\/kit$/,
      `export { resolveKitProfile } from ${real("src/profiles/kit.ts")};
       import { createMemoryProfileStore } from ${real("src/profiles/store.ts")};
       const store = createMemoryProfileStore([{ id: "${MEMBER}", username: "synthetic-w5",
         avatar: null, bio: null, games: [], timezone: null }]);
       export const kitProfileDeps = () => ({ storeFor: async () => store,
         statsFor: async () => null, sessionSecret: "synthetic-secret", overlapSelfStats: false });`,
    ],
    [
      /account-member\.ts$/,
      `import { resolveRequestSession } from ${real("src/kit-session.ts")};
       export const accountMember = async (request) => {
         if ((request.headers.get("cookie") ?? "").includes("${SESSION}=member")) return "${MEMBER}";
         const { sessions, env } = globalThis.${KEY};
         const auth = await resolveRequestSession(request,
           { sessionSecret: env.SESSION_SECRET, store: sessions, roleRecheck: null });
         return auth.session?.member ? auth.session.userId : 401;
       };
       export const accountGameStore = async () => globalThis.${KEY}.sim.account;`,
    ],
  ];
  const outfile = join(scratch, "routes.mjs");
  await build({
    stdin: {
      contents: `export { load as game } from ${route("games/[slug]/+page.server.ts")};
        export { load as profile } from ${route("profile/+page.server.ts")};
        export { POST as post } from ${route("saved-games/+server.ts")};`,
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
        name: "two-guest-game-routes-stubs",
        setup(plugin) {
          for (const [filter, contents] of stubs) {
            plugin.onResolve({ filter }, () => ({ path: filter.source, namespace: "stub" }));
            plugin.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) =>
              path === filter.source ? { contents, loader: "js", resolveDir: root } : undefined,
            );
          }
        },
      },
    ],
  });
  const routes = (await import(pathToFileURL(outfile).href)) as {
    game: Load;
    profile: Load;
    post: Post;
  };
  [loadGame, loadProfile, post] = [routes.game, routes.profile, routes.post];
  const gamePage = await createKitSsrRenderer("web/src/routes/games/[slug]/+page.svelte");
  const profilePage = await createKitSsrRenderer("web/src/routes/profile/+page.svelte");
  cleanups.push(gamePage.cleanup, profilePage.cleanup);
  [renderGame, renderProfile] = [gamePage.renderPage, profilePage.renderPage];
}, 120_000);

const ON = {
  APP_URL: WEB,
  SESSION_SECRET: "synthetic-secret",
  IGDB_GAMES_ENABLED: "true",
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
  GDA_ENABLED: "true",
  GDA_API_URL: API,
  GDA_API_KEY: "synthetic-key",
  ADMIN_DB: db,
};

beforeEach(() => {
  vi.stubGlobal("fetch", gameDataApi);
  vi.spyOn(console, "info").mockImplementation(() => {});
  for (const key of Object.keys(seams.env)) delete seams.env[key];
  Object.assign(seams.env, ON);
  seams.sim = simulatedAccount([MEMBER]);
  seams.sessions = createMemorySessionStore();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const cleanup of cleanups) cleanup();
  delete (globalThis as Record<string, unknown>)[KEY];
  if (views) writeFileSync(join(views, "SHA256SUMS"), sums.join(""));
});

function save(name: string, body: string) {
  if (!views) return;
  mkdirSync(dirname(join(views, name)), { recursive: true });
  writeFileSync(join(views, name), body);
  sums.push(`${createHash("sha256").update(body).digest("hex")}  ${name}\n`);
}

/** One browser profile's cookie jar. `restart` keeps only cookies with a lifetime. */
class Browser {
  jar = new Map<string, { value: string; lasting: boolean }>();
  constructor(
    readonly blocked = false,
    readonly signedIn = false,
  ) {}
  headers(extra: Record<string, string> = {}) {
    const pairs = [...this.jar].map(([name, { value }]) => `${name}=${value}`);
    if (this.signedIn) pairs.push(`${SESSION}=member`);
    return pairs.length ? { ...extra, cookie: pairs.join("; ") } : extra;
  }
  take(response: Response) {
    if (this.blocked) return;
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attrs] = line.split(";").map((part) => part.trim());
      const at = pair.indexOf("=");
      const age = attrs.find((a) => /^max-age=/i.test(a))?.split("=")[1];
      if (age === "0") this.jar.delete(pair.slice(0, at));
      else this.jar.set(pair.slice(0, at), { value: pair.slice(at + 1), lasting: !!age });
    }
  }
  restart() {
    const next = new Browser(this.blocked, this.signedIn);
    for (const [name, cookie] of this.jar) if (cookie.lasting) next.jar.set(name, cookie);
    return next;
  }
  clearSiteData() {
    this.jar.clear();
  }
  signIn() {
    const next = new Browser(this.blocked, true);
    next.jar = new Map(this.jar);
    return next;
  }
  signOut() {
    const next = new Browser(this.blocked, false);
    next.jar = new Map(this.jar);
    return next;
  }
}

async function gamePage(browser: Browser, path: string) {
  const url = new URL(path, WEB);
  const slug = url.pathname.replace(/^\/games\//, "");
  const data = await loadGame({
    params: { slug },
    url,
    locals: { requestId: "r1" },
    request: new Request(url, { headers: browser.headers() }),
    setHeaders: () => undefined,
    isDataRequest: false,
  });
  return { data, html: renderGame(data) };
}

async function profilePage(browser: Browser, path = "/profile") {
  const url = new URL(path, WEB);
  const session = browser.signedIn
    ? { userId: MEMBER, username: "synthetic-w5", avatar: null, member: true, moderator: false }
    : null;
  try {
    const data = await loadProfile({
      locals: { status: session ? "authenticated" : "anonymous", session, joinResult: null },
      url,
      cookies: { set: () => undefined },
      request: new Request(url, { headers: browser.headers() }),
      setHeaders: () => undefined,
    });
    return { html: renderProfile(data), redirect: null };
  } catch (thrown) {
    const { status, location } = thrown as { status?: number; location?: string };
    if (status !== 302) throw thrown;
    return { html: "", redirect: location ?? null };
  }
}

/** /profile as the Kit hook resolves it from the browser's real session cookie. */
async function signedInProfile(browser: Browser, path: string) {
  const url = new URL(path, WEB);
  const request = new Request(url, { headers: browser.headers() });
  const auth = await resolveRequestSession(request, {
    sessionSecret: String(seams.env.SESSION_SECRET),
    store: sessions(),
    roleRecheck: null,
  });
  const data = await loadProfile({
    locals: { ...auth, joinResult: null },
    url,
    cookies: { set: () => undefined },
    request,
    setHeaders: () => undefined,
  });
  return renderProfile(data);
}

const sessions = () => {
  if (!seams.sessions) throw new Error("no session store");
  return seams.sessions;
};

/** A simulated Discord that signs in the synthetic member; nothing leaves the process. */
async function discord(input: string | URL | Request, init?: RequestInit) {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "synthetic-token" });
  if (url.endsWith("/users/@me"))
    return Response.json({ id: MEMBER, username: "synthetic-w5", global_name: null, avatar: null });
  if (init?.method === "PUT") return new Response(null, { status: 204 });
  return Response.json({ roles: [], joined_at: "2026-01-01T00:00:00Z" });
}

/** Follow a sign-in link through the real start and callback handlers; returns the landing. */
async function signInThrough(browser: Browser, href: string) {
  const env = {
    ...seams.env,
    DISCORD_CLIENT_ID: "synthetic-client",
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_GUILD_ID: "100000000000000900",
    DISCORD_INVITE_URL: "https://discord.invalid/synthetic",
    DISCORD_BOT_TOKEN: "synthetic-bot",
  } as unknown as Env;
  vi.stubGlobal("fetch", discord);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const start = await startDiscordLogin(
      new Request(new URL(href, WEB), { headers: browser.headers() }),
      env,
      async () => sessions(),
    );
    browser.take(start);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
    const callback = await completeDiscordLogin(
      new Request(`${WEB}/auth/discord/callback?code=synthetic&state=${state}`, {
        headers: browser.headers(),
      }),
      env,
      async () => sessions(),
      "r1",
      new Headers(),
    );
    browser.take(callback);
    return callback.headers.get("location") ?? "";
  } finally {
    vi.stubGlobal("fetch", gameDataApi);
  }
}

const signInLink = (html: string) =>
  /<a[^>]*href="([^"]+)"[^>]*data-testid="signin"/.exec(html)?.[1]?.replaceAll("&amp;", "&") ?? "";

/** The request a browser sends for the rendered form whose button reads `button`. */
function formRequest(browser: Browser, html: string, button: string, checked: string[] = []) {
  const form = elements(parse(html)).find(
    (el) =>
      el.tagName === "form" &&
      elements(el).some(
        (b) =>
          b.tagName === "button" && attr(b, "type") === "submit" && textOf(b).trim() === button,
      ),
  );
  if (!form) throw new Error(`no form with ${button}`);
  const body = new URLSearchParams();
  for (const input of elements(form).filter((el) => el.tagName === "input")) {
    const [name, value, type] = [attr(input, "name"), attr(input, "value"), attr(input, "type")];
    if (!name || value === undefined) continue;
    if (type === "checkbox" && !checked.includes(value)) continue;
    body.append(name, value);
  }
  return new Request(new URL(attr(form, "action") ?? "", WEB), {
    method: "POST",
    body,
    headers: browser.headers({ origin: WEB, "content-type": "application/x-www-form-urlencoded" }),
  });
}

/** Submit the rendered form whose button reads `button`, as the browser would. */
async function submit(browser: Browser, html: string, button: string, checked: string[] = []) {
  const response = await post({ request: formRequest(browser, html, button, checked) });
  browser.take(response);
  return response;
}

const savedSection = (html: string) =>
  text(/<section id="saved-games"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "");
const SAVE = "Save this edition in this browser";
const NOTICE = "Kept in a cookie in this browser for 365 days after you save it.";

/** Save one edition from its own game page, then land where the redirect points. */
async function saveFrom(browser: Browser, edition: typeof A) {
  const { html } = await gamePage(browser, edition.path);
  const response = await submit(browser, html, SAVE);
  expect(response.status).toBe(303);
  const landed = await gamePage(browser, response.headers.get("location") ?? "");
  return { response, landed };
}

describe("a visitor's games saved in this browser", () => {
  it("keeps two editions across a restart, removes the right one, and keeps namesakes apart", async () => {
    let browser = new Browser();
    const fresh = await gamePage(browser, A.path);
    save("guest/1-fresh-game-page.html", fresh.html);
    expect(text(fresh.html)).toContain(SAVE);
    expect(savedSection(fresh.html)).toBe("");

    const first = await saveFrom(browser, A);
    expect(first.response.headers.get("location")).toBe(
      `/games/drift-vale?offer=xbox%3A9NDRIFTVALEA&region=us&saved=xbox%3A9NDRIFTVALEA#saved-games`,
    );
    expect(first.response.headers.get("set-cookie")).toMatch(
      /^__Host-two_guest_games_xbox_9NDRIFTVALEA=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(text(first.landed.html)).toContain("This edition is saved in this browser.");
    await saveFrom(browser, B);
    await saveFrom(browser, E);

    browser = browser.restart();
    const reopened = await gamePage(browser, A.path);
    save("guest/2-reopened.html", reopened.html);
    const list = savedSection(reopened.html);
    expect(list).toContain("Drift Vale Standard · PC");
    expect(list).toContain("Drift Vale Deluxe · PC");
    expect(list.match(/Drift Vale/g)).toHaveLength(3);
    expect(reopened.html).toContain(
      'href="/games/drift-vale-2?offer=xbox%3A9NNAMESAKEE0&amp;region=us"',
    );
    expect(text(reopened.html)).not.toContain(SAVE);

    const removed = await submit(browser, reopened.html, "Remove");
    expect(removed.headers.get("location")).toBe(
      "/games/drift-vale?offer=xbox%3A9NDRIFTVALEA&region=us#saved-games",
    );
    const after = await gamePage(browser.restart(), B.path);
    save("guest/3-after-remove.html", after.html);
    const left = savedSection(after.html);
    expect(left).toContain("Drift Vale Deluxe · PC");
    expect(left).not.toContain("Standard · PC Remove Drift Vale Deluxe");
    expect(after.data.guest).toMatchObject({
      games: [
        { store: "xbox", productId: "9NDRIFTVALEB", slug: "drift-vale", edition: "Deluxe" },
        { store: "xbox", productId: "9NNAMESAKEE0", slug: "drift-vale-2" },
      ],
    });
  });

  it("keeps each edition 365 days from its own save, and a removal deletes only that edition", async () => {
    const browser = new Browser();
    const written = (response: Response) =>
      response.headers
        .get("set-cookie")
        ?.match(/^(__Host-[^=]+)=.*; Max-Age=(\d+);/)
        ?.slice(1);
    const year = String(365 * 24 * 60 * 60);
    const [cookieA, cookieB] = ["xbox_9NDRIFTVALEA", "xbox_9NDRIFTVALEB"].map(
      (id) => `__Host-two_guest_games_${id}`,
    );
    const page = await gamePage(browser, A.path);
    expect(text(page.html)).toContain(`${SAVE} ${NOTICE}`);
    expect(written(await submit(browser, page.html, SAVE))).toEqual([cookieA, year]);
    expect((await submit(browser, page.html, SAVE)).headers.get("set-cookie")).toBeNull();
    expect(written((await saveFrom(browser, B)).response)).toEqual([cookieB, year]);

    const listed = await gamePage(browser, A.path);
    expect(text(listed.html)).not.toContain(NOTICE);
    expect(written(await submit(browser, listed.html, "Remove"))).toEqual([cookieA, "0"]);
    expect([...browser.jar.keys()]).toEqual([cookieB]);
    expect((await submit(browser, listed.html, "Remove")).headers.get("set-cookie")).toBeNull();

    const last = await gamePage(browser, B.path);
    expect(written(await submit(browser, last.html, "Remove"))).toEqual([cookieB, "0"]);
    expect(browser.jar.size).toBe(0);
    expect((await submit(new Browser(), last.html, "Remove")).headers.get("set-cookie")).toBeNull();
  });

  it("starts empty in a second profile and after clearing site data", async () => {
    const first = new Browser();
    await saveFrom(first, A);
    const second = await gamePage(new Browser(), A.path);
    save("guest/4-second-profile.html", second.html);
    expect(savedSection(second.html)).toBe("");
    expect(text(second.html)).toContain(SAVE);

    first.clearSiteData();
    const cleared = await gamePage(first, A.path);
    save("guest/5-cleared-site-data.html", cleared.html);
    expect(savedSection(cleared.html)).toBe("");
    expect((cleared.data.guest as { games: unknown[] }).games).toEqual([]);
  });

  it("keeps the page usable and says the save did not persist when cookies are blocked", async () => {
    const blocked = new Browser(true);
    const { landed } = await saveFrom(blocked, B);
    save("guest/6-storage-unavailable.html", landed.html);
    expect(landed.html).toContain('role="status"');
    expect(savedSection(landed.html)).toContain(
      "Your save did not persist, so nothing is saved in this browser.",
    );
    expect(text(landed.html)).toContain("Edition Deluxe Platform PC");
    expect(text(landed.html)).toContain(SAVE);

    const forged = new Browser();
    forged.jar.set("__Host-two_guest_games_xbox_9NDRIFTVALEA", {
      value: "%7B%7D.forged",
      lasting: true,
    });
    const signed = new Browser();
    await saveFrom(signed, A);
    const [copied] = [...signed.jar.values()];
    if (copied) forged.jar.set("__Host-two_guest_games_xbox_9NDRIFTVALEB", copied);
    expect((await gamePage(forged, A.path)).data.guest).toMatchObject({
      games: [],
      persisted: true,
    });
  });

  it("saves catalog-length names, keeps earlier saves when the cookie is full, and refuses a bad return", async () => {
    const browser = new Browser();
    const send = async (fields: Record<string, string>) => {
      const response = await post({
        request: new Request(`${WEB}/saved-games`, {
          method: "POST",
          body: new URLSearchParams(fields),
          headers: browser.headers({
            origin: WEB,
            "content-type": "application/x-www-form-urlencoded",
          }),
        }),
      });
      browser.take(response);
      return response;
    };
    const saveNamed = (productId: string, name: string) =>
      send({
        intent: "save",
        game: `/games/${A.slug}`,
        offer: `xbox:${productId}`,
        region: "us",
        name,
        edition: "",
        platform: "",
      });
    const long = "Drift Vale ".repeat(46).slice(0, 500);
    const first = await saveNamed("W5LONG", long);
    expect(first.status).toBe(303);
    expect(first.headers.get("set-cookie")).toMatch(/^__Host-two_guest_games_xbox_W5LONG=/);

    let full: Response | undefined;
    const kept: string[] = ["W5LONG"];
    for (let i = 0; i < 10 && !full; i++) {
      const response = await saveNamed(`W5FILL${i}`, `Kestrel ${i} `.repeat(30));
      expect(response.status).toBe(303);
      if (response.headers.get("set-cookie")) kept.push(`W5FILL${i}`);
      else full = response;
    }
    expect(full, "the cookie never filled").toBeDefined();
    const landed = await gamePage(browser, full!.headers.get("location") ?? "");
    save("guest/7-cookie-full.html", landed.html);
    const section = savedSection(landed.html);
    expect(section).toContain(
      "Your save did not persist. There is no room for that edition in this browser's list. The games below are still saved.",
    );
    expect(section).not.toContain("nothing is saved");
    expect(landed.data.guest).toMatchObject({
      games: kept.map((productId) => ({ productId })),
      persisted: false,
    });
    expect(section).toContain(long);

    const jar = new Map(browser.jar);
    for (const back of ["/\\[", "/%5C%5B", "https://evil.example/profile", "//evil.example"]) {
      const bad = await send({ intent: "remove", offer: "xbox:W5LONG", return: back });
      expect(bad.status, back).toBe(400);
      expect(bad.headers.get("set-cookie")).toBeNull();
    }
    expect(browser.jar).toEqual(jar);
  });

  it("refuses a cross-site save and stays off with the account lists flag", async () => {
    const browser = new Browser();
    const { html } = await gamePage(browser, A.path);
    const response = await post({
      request: new Request(`${WEB}/saved-games`, {
        method: "POST",
        body: "intent=save",
        headers: {
          origin: "https://elsewhere.example",
          "content-type": "application/x-www-form-urlencoded",
        },
      }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    delete seams.env.ACCOUNT_GAME_LISTS_ENABLED;
    expect((await submit(browser, html, SAVE)).status).toBe(404);
    const off = await gamePage(browser, A.path);
    expect(off.data.guest).toBeUndefined();
    expect(text(off.html)).not.toContain(SAVE);
  });
});

describe("saving in this browser whether signed in or not", () => {
  it("gives a visitor and a signed-in member the same per-edition cookie and never touches the account", async () => {
    for (const [who, start] of [
      ["visitor", new Browser()],
      ["member", new Browser().signIn()],
    ] as const) {
      const sim = seams.sim;
      if (!sim) throw new Error("no simulated account");
      const before = sim.state();
      const calls = sim.calls.length;
      const page = await gamePage(start, A.path);
      expect(text(page.html), who).toContain(SAVE);
      expect(text(page.html), who).toContain(NOTICE);

      const { response } = await saveFrom(start, A);
      expect(response.headers.get("set-cookie"), who).toMatch(
        /^__Host-two_guest_games_xbox_9NDRIFTVALEA=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
      );
      const reopened = await gamePage(start.restart(), B.path);
      expect(savedSection(reopened.html), who).toContain("Drift Vale Standard · PC");

      const removed = await submit(start, reopened.html, "Remove");
      expect(removed.headers.get("set-cookie"), who).toMatch(
        /^__Host-two_guest_games_xbox_9NDRIFTVALEA=; Max-Age=0;/,
      );
      expect(savedSection((await gamePage(start.restart(), B.path)).html), who).toBe("");
      expect(sim.state(), who).toEqual(before);
      expect(sim.calls.length, who).toBe(calls);
    }
  });
});

describe("two tabs of one browser changing the list at once", () => {
  const listed = async (browser: Browser) =>
    ((await gamePage(browser, A.path)).data.guest as { games: GuestGame[] }).games
      .map(offerKey)
      .sort();
  /** Both tabs send with the cookies they had before either answer arrived. */
  async function overlap(browser: Browser, first: Request, second: Request, order: "12" | "21") {
    const answers = [await post({ request: first }), await post({ request: second })];
    for (const i of order === "12" ? [0, 1] : [1, 0]) browser.take(answers[i]!);
    return answers;
  }

  for (const order of ["12", "21"] as const) {
    it(`keeps both saves and every removal, answers applied ${order}`, async () => {
      const saves = new Browser();
      const [a, e] = [await gamePage(saves, A.path), await gamePage(saves, E.path)];
      await overlap(
        saves,
        formRequest(saves, a.html, SAVE),
        formRequest(saves, e.html, SAVE),
        order,
      );
      expect(await listed(saves)).toEqual([offerKey(A), offerKey(E)].sort());

      const mixed = new Browser();
      await saveFrom(mixed, A);
      const [listing, other] = [await gamePage(mixed, A.path), await gamePage(mixed, E.path)];
      await overlap(
        mixed,
        formRequest(mixed, listing.html, "Remove"),
        formRequest(mixed, other.html, SAVE),
        order,
      );
      expect(await listed(mixed)).toEqual([offerKey(E)]);

      const removals = new Browser();
      await saveFrom(removals, A);
      await saveFrom(removals, E);
      const both = await gamePage(removals, A.path);
      const forms = elements(parse(both.html)).filter(
        (el) => el.tagName === "form" && textOf(el).includes("Remove"),
      );
      expect(forms).toHaveLength(2);
      const removeOne = (key: string) =>
        new Request(`${WEB}/saved-games`, {
          method: "POST",
          body: new URLSearchParams({ intent: "remove", offer: key, return: "/games/drift-vale" }),
          headers: removals.headers({
            origin: WEB,
            "content-type": "application/x-www-form-urlencoded",
          }),
        });
      await overlap(removals, removeOne(offerKey(A)), removeOne(offerKey(E)), order);
      expect(await listed(removals)).toEqual([]);

      const twice = new Browser();
      const [one, two] = [await gamePage(twice, A.path), await gamePage(twice, A.path)];
      await overlap(
        twice,
        formRequest(twice, one.html, SAVE),
        formRequest(twice, two.html, SAVE),
        order,
      );
      expect(await listed(twice)).toEqual([offerKey(A)]);
    });
  }

  it("sends nothing for a stale removal and keeps the other tab's later save", async () => {
    const browser = new Browser();
    await saveFrom(browser, A);
    const [first, second] = [await gamePage(browser, A.path), await gamePage(browser, A.path)];
    await submit(browser, first.html, "Remove");
    const stale = await submit(browser, second.html, "Remove");
    expect(stale.headers.get("set-cookie")).toBeNull();
    await saveFrom(browser, E);
    expect(await listed(browser)).toEqual([offerKey(E)]);
  });
});

describe("copying the guest list to a simulated account on /profile", () => {
  async function guestWithThree() {
    const browser = new Browser();
    for (const edition of [A, B, E]) await saveFrom(browser, edition);
    return browser;
  }
  const sim = () => {
    if (!seams.sim) throw new Error("no simulated account");
    return seams.sim;
  };
  const chosen = [A, B, E].map(offerKey);

  it("offers the copy on sign-in with nothing chosen, and copies one of each game when accepted twice", async () => {
    const member = (await guestWithThree()).signIn();
    sim().add(MEMBER, "kestrel-run", "ignored");
    const before = sim().state();
    const offered = await profilePage(member);
    save("account/1-sign-in-offer.html", offered.html);
    expect(text(offered.html)).toContain("Copy to your account?");
    const section = /<section id="saved-games"[\s\S]*?<\/section>/.exec(offered.html)?.[0] ?? "";
    expect(section.match(/type="checkbox"/g)).toHaveLength(3);
    expect(section).not.toMatch(/<input[^>]*checked/);
    expect(sim().calls).toEqual([]);

    const run1 = await submit(member, offered.html, "Copy chosen games", chosen);
    expect(run1.status).toBe(303);
    expect(run1.headers.get("location")).toBe("/profile#account-games");
    const afterRun1 = sim().state();
    const run2 = await submit(member.restart(), offered.html, "Copy chosen games", chosen);
    expect(run2.headers.get("location")).toBe("/profile#account-games");
    const afterRun2 = sim().state();
    expect(afterRun2).toEqual(afterRun1);
    expect(afterRun2.rows).toEqual([
      { memberId: MEMBER, igdbId: 9001, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9002, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9003, list: "ignored" },
    ]);
    expect(afterRun2.users).toEqual(before.users);
    expect(sim().calls.filter(([op]) => op === "add")).toEqual([
      ["add", MEMBER, 9001],
      ["add", MEMBER, 9002],
    ]);
    expect(new Set(sim().calls.map(([op]) => op))).toEqual(new Set(["read", "find", "add"]));
    const copied = await profilePage(member);
    save("account/2-after-accept.html", copied.html);
    expect(text(copied.html)).not.toContain("Copy to your account?");
    save(
      "account/accept-twice.json",
      `${JSON.stringify({ chosen, before, afterRun1, afterRun2, calls: sim().calls }, null, 2)}\n`,
    );
  });

  it("changes nothing when the member refuses", async () => {
    const member = (await guestWithThree()).signIn();
    sim().add(MEMBER, "kestrel-run", "wishlist");
    const before = sim().state();
    const jar = new Map(member.jar);
    const offered = await profilePage(member);
    const notNow = /<a[^>]*href="([^"]+)"[^>]*>Not now<\/a>/.exec(offered.html)?.[1];
    expect(notNow).toBe("/profile?guest-copy=no#saved-games");
    const declined = await profilePage(member, notNow);
    save("account/3-refused.html", declined.html);
    expect(text(declined.html)).not.toContain("Copy to your account?");
    expect(savedSection(declined.html)).toContain("Drift Vale Deluxe · PC");
    const empty = await submit(member, offered.html, "Copy chosen games", []);
    expect(empty.headers.getSetCookie()).toEqual([]);
    expect(sim().state()).toEqual(before);
    expect(sim().calls).toEqual([]);
    expect(member.jar).toEqual(jar);
    save(
      "account/refusal.json",
      `${JSON.stringify({ before, after: sim().state(), calls: sim().calls }, null, 2)}\n`,
    );
  });

  it("hides account-only games after sign-out and copies nothing for a visitor", async () => {
    const member = (await guestWithThree()).signIn();
    const offered = await profilePage(member);
    await submit(member, offered.html, "Copy chosen games", [offerKey(A)]);
    sim().add(MEMBER, "kestrel-run", "wishlist");
    const signedIn = await profilePage(member);
    save("account/4-signed-in.html", signedIn.html);
    expect(text(signedIn.html)).toContain("Kestrel Run");

    const visitor = member.signOut();
    expect((await profilePage(visitor)).redirect).toMatch(/^\/auth\//);
    const page = await gamePage(visitor, B.path);
    save("account/5-signed-out-game-page.html", page.html);
    expect(text(page.html)).not.toContain("Kestrel Run");
    expect(savedSection(page.html)).not.toContain("Copy to your account?");
    expect(savedSection(page.html)).toContain("Drift Vale Standard · PC");

    const before = sim().state();
    const refused = await submit(visitor, offered.html, "Copy chosen games", chosen);
    expect(refused.status).toBe(401);
    expect(sim().state()).toEqual(before);
  });
});

describe("signing in from a game page with games saved in this browser", () => {
  const sim = () => {
    if (!seams.sim) throw new Error("no simulated account");
    return seams.sim;
  };
  const chosen = [A, B, E].map(offerKey);

  /** A guest saves three editions, then uses the game page's own sign-in link. */
  async function signInFromGame(run: string) {
    const browser = new Browser();
    for (const edition of [A, B, E]) await saveFrom(browser, edition);
    const page = await gamePage(browser, B.path);
    const href = signInLink(page.html);
    const landing = await signInThrough(browser, href);
    const offered = await signedInProfile(browser, landing);
    save(`sign-in/${run}-1-game-page.html`, page.html);
    save(`sign-in/${run}-2-landing.html`, offered);
    expect({ href, landing }).toEqual({
      href: "/auth/discord?next=%2Fprofile%23saved-games",
      landing: "/profile#saved-games",
    });
    expect(browser.jar.has(SESSION)).toBe(true);
    expect(savedSection(offered)).toContain("Copy to your account?");
    const boxes = /<section id="saved-games"[\s\S]*?<\/section>/.exec(offered)?.[0] ?? "";
    expect(boxes.match(/type="checkbox"/g)).toHaveLength(3);
    expect(boxes).not.toMatch(/<input[^>]*checked/);
    expect(sim().calls).toEqual([]);
    return { browser, offered, href, landing };
  }

  it("copies one of each chosen game when the offer is accepted twice", async () => {
    sim().add(MEMBER, "kestrel-run", "ignored");
    const before = sim().state();
    const { browser, offered, href, landing } = await signInFromGame("accept");
    expect(sim().state()).toEqual(before);
    const run1 = await submit(browser, offered, "Copy chosen games", chosen);
    expect(run1.headers.get("location")).toBe("/profile#account-games");
    const afterRun1 = sim().state();
    const run2 = await submit(browser.restart(), offered, "Copy chosen games", chosen);
    expect(run2.headers.get("location")).toBe("/profile#account-games");
    const afterRun2 = sim().state();
    expect(afterRun2).toEqual(afterRun1);
    expect(afterRun2.rows).toEqual([
      { memberId: MEMBER, igdbId: 9001, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9002, list: "wishlist" },
      { memberId: MEMBER, igdbId: 9003, list: "ignored" },
    ]);
    expect(afterRun2.users).toEqual(before.users);
    expect(sim().calls.filter(([op]) => op === "add")).toEqual([
      ["add", MEMBER, 9001],
      ["add", MEMBER, 9002],
    ]);
    const after = await signedInProfile(browser, "/profile#account-games");
    save("sign-in/accept-3-after.html", after);
    expect(savedSection(after)).not.toContain("Copy to your account?");
    save(
      "sign-in/accept-twice.json",
      `${JSON.stringify({ href, landing, chosen, before, afterRun1, afterRun2, calls: sim().calls }, null, 2)}\n`,
    );
  });

  it("changes nothing when the offer is refused", async () => {
    sim().add(MEMBER, "kestrel-run", "wishlist");
    const before = sim().state();
    const { browser, offered, href, landing } = await signInFromGame("refuse");
    const jar = new Map(browser.jar);
    const notNow = /<a[^>]*href="([^"]+)"[^>]*>Not now<\/a>/.exec(offered)?.[1] ?? "";
    const declined = await signedInProfile(browser, notNow);
    save("sign-in/refuse-3-declined.html", declined);
    expect(savedSection(declined)).not.toContain("Copy to your account?");
    expect(savedSection(declined)).toContain("Drift Vale Deluxe · PC");
    expect(
      (await submit(browser, offered, "Copy chosen games", [])).headers.getSetCookie(),
    ).toEqual([]);
    expect(sim().state()).toEqual(before);
    expect(sim().calls).toEqual([]);
    expect(browser.jar).toEqual(jar);
    save(
      "sign-in/refusal.json",
      `${JSON.stringify({ href, landing, notNow, before, after: sim().state(), calls: sim().calls }, null, 2)}\n`,
    );
  });

  it("hides account-only games after a real sign-out and keeps only this browser's list", async () => {
    const { browser, offered } = await signInFromGame("sign-out");
    await submit(browser, offered, "Copy chosen games", [offerKey(A)]);
    sim().add(MEMBER, "kestrel-run", "wishlist");
    const signedIn = await signedInProfile(browser, "/profile#account-games");
    save("sign-in/sign-out-3-signed-in.html", signedIn);
    expect(text(signedIn)).toContain("Kestrel Run");

    const request = new Request(`${WEB}/logout`, {
      method: "POST",
      headers: browser.headers({ origin: WEB }),
    });
    browser.take(
      await signOut(new Context(request, { env: seams.env as unknown as Env }), async () =>
        sessions(),
      ),
    );
    expect(browser.jar.has(SESSION)).toBe(false);
    expect((await profilePage(browser)).redirect).toMatch(/^\/auth\//);
    const page = await gamePage(browser, B.path);
    save("sign-in/sign-out-4-game-page.html", page.html);
    expect(text(page.html)).not.toContain("Kestrel Run");
    expect(savedSection(page.html)).not.toContain("Copy to your account?");
    expect(savedSection(page.html)).toContain("Drift Vale Standard · PC");
    const before = sim().state();
    expect((await submit(browser, offered, "Copy chosen games", chosen)).status).toBe(401);
    expect(sim().state()).toEqual(before);
    save("sign-in/sign-out.json", `${JSON.stringify({ before, after: sim().state() }, null, 2)}\n`);
  });

  it("keeps the ordinary sign-in link with nothing saved, and with the flag off", async () => {
    const empty = await gamePage(new Browser(), A.path);
    expect(signInLink(empty.html)).toBe("/auth/discord");
    const browser = new Browser();
    await saveFrom(browser, A);
    delete seams.env.ACCOUNT_GAME_LISTS_ENABLED;
    const off = await gamePage(browser, A.path);
    save("sign-in/flag-off-game-page.html", off.html);
    expect(signInLink(off.html)).toBe("/auth/discord");
    expect(text(off.html)).not.toContain("Saved in this browser");
    expect(await signInThrough(browser, signInLink(off.html))).toBe("/?n=already_member");
    expect(sim().calls).toEqual([]);
  });
});

describe("Kit hook dispatch of /saved-games", () => {
  it.each([
    [ON, 303],
    [{ ...ON, ACCOUNT_GAME_LISTS_ENABLED: undefined }, 404],
  ])("routes the save to Kit only with the account lists flag (%#)", async (flags, status) => {
    const request = new Request(`${WEB}/saved-games`, { method: "POST", headers: { origin: WEB } });
    const route = vi.fn(async () => new Response(null, { status: 303 }));
    const honoFetch = vi.fn(async () => new Response("Not found", { status: 404 }));
    const response = await dispatchHookRequest(
      {
        request,
        url: new URL(request.url),
        route: { id: "/saved-games" },
        isDataRequest: false,
        locals: {},
      },
      { appUrl: WEB, apiFamilies: [kitGuestGamesFamily(flags)], honoFetch, resolve: route },
    );
    expect(response.status).toBe(status);
    expect(route).toHaveBeenCalledTimes(status === 303 ? 1 : 0);
  });

  it("is registered in the production Kit hook", () => {
    const hook = readFileSync(join(root, "web/src/hooks.server.ts"), "utf8");
    expect(hook).toContain("      kitGuestGamesFamily(env),\n");
  });
});
