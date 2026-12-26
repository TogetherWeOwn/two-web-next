import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { startDiscordLogin } from "../src/auth/discord-login";
import { completeDiscordLogin } from "../src/auth/routes";
import { signOut } from "../src/auth/sign-out";
import type { Env } from "../src/env";
import { handleAccountGameList } from "../src/games/account-list-route";
import type { AccountGameLists, GameListKind, SavedEdition } from "../src/games/account-lists";
import { type GuestCopyAccount, type GuestGame, guestGameKey } from "../src/games/guest-games";
import { kitGuestGamesFamily } from "../src/games/guest-games-route";
import { offerKey } from "../src/games/offer-selection";
import { safeNext } from "../src/join/service";
import { resolveRequestSession } from "../src/kit-session";
import { dispatchHookRequest } from "../src/route-ownership";
import { createMemorySessionStore, type SessionStore, type Sql } from "../src/sessions";
import { renderSitePage } from "../src/site-page";
import { WRITE_THROTTLE_PER_MINUTE } from "../src/throttle";
import examples from "./fixtures/two/examples.json";
import { htmlText as text } from "./helpers/html-text";
import { withA1Identity } from "./helpers/a1-identity";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";
import { knownRoster } from "./helpers/known-roster";
import { authTestDatabaseUrl } from "./helpers/auth-test-db";
import { withThrottleTx } from "./helpers/throttle-tx-double";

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
/** A's product in the UK. */
const GB = { ...A, region: "gb", path: A.path.replace("region=us", "region=gb") };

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
  const region = url.searchParams.get("region") ?? "us";
  const body = recorded.get(`${url.pathname}${url.search.replace("region=gb", "region=us")}`);
  if (!body) return new Response(null, { status: 404 });
  // The same store products, offered in the region asked for.
  const offers = JSON.stringify(withA1Identity(body));
  return Response.json(JSON.parse(offers.replaceAll('"region":"us"', `"region":"${region}"`)));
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
  const editions = new Map<string, SavedEdition>();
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
    // Any change to the account's lists or editions changes this, as in the real `ownerGamesFor`.
    version: createHash("sha256")
      .update(JSON.stringify([memberId, lists(memberId), [...editions]]))
      .digest("hex"),
    lists: { ...lists(memberId), owned: { complete: true, games: [] }, alerts: {}, unpriced: [] },
    editions: [...editions.values()],
    notSaved: false,
    alertsEnabled: false,
    emailEnabled: false,
    emailStatus: "off",
  });
  return { account, calls, add, state, ownerGames, editions };
}

type Sim = ReturnType<typeof simulatedAccount>;
type Load = (event: unknown) => Promise<Record<string, unknown>>;
type Post = (event: { request: Request }) => Promise<Response>;
const seams: {
  env: Record<string, unknown>;
  sim?: Sim;
  sessions?: SessionStore;
  /** Times a request asked who the member is. */
  lookups: number;
  renderSitePage: typeof renderSitePage;
} = { env: {}, lookups: 0, renderSitePage };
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
      /\.\/site-page$/,
      `export const renderSitePage = (page) => globalThis.${KEY}.renderSitePage(page);`,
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
         globalThis.${KEY}.lookups++;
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

/** The page a browser ends on, following the page's own redirect. `site` is Sec-Fetch-Site. */
async function gamePage(
  browser: Browser,
  path: string,
  site = "none",
): Promise<{ data: Record<string, unknown>; html: string; path: string }> {
  const url = new URL(path, WEB);
  const slug = url.pathname.replace(/^\/games\//, "");
  const load = loadGame({
    params: { slug },
    url,
    locals: { requestId: "r1" },
    request: new Request(url, { headers: browser.headers({ "sec-fetch-site": site }) }),
    setHeaders: () => undefined,
    isDataRequest: false,
  });
  const data = await load.catch((thrown: { status?: number; location?: string }) => {
    if (thrown.status === 303 && thrown.location) return thrown.location;
    throw thrown;
  });
  if (typeof data === "string") return gamePage(browser, data, site);
  return { data, html: renderGame(data), path };
}

/** The page a save's own redirect opens, which a browser requests as same-origin. */
const landOn = (browser: Browser, response: Response) =>
  gamePage(browser, response.headers.get("location") ?? "", "same-origin");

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

const sessionOf = (request: Request) =>
  resolveRequestSession(request, {
    sessionSecret: String(seams.env.SESSION_SECRET),
    store: sessions(),
    roleRecheck: null,
  });

/** /profile as the Kit hook resolves it from the browser's real session cookie. */
async function signedInProfile(browser: Browser, path: string) {
  const url = new URL(path, WEB);
  const request = new Request(url, { headers: browser.headers() });
  const headers = new Headers();
  const data = await loadProfile({
    locals: { ...(await sessionOf(request)), joinResult: null },
    url,
    cookies: { set: () => undefined },
    request,
    setHeaders: (values: Record<string, string>) => {
      for (const [name, value] of Object.entries(values)) headers.set(name, value);
    },
  });
  const html = renderProfile(data);
  // The page stays hidden in the browser unless the response names the version it carries.
  expect(html).toContain(`data-profile-version="${headers.get("x-two-profile-version")}"`);
  return html;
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
    ROSTER_STORE: knownRoster,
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

async function signOutThrough(browser: Browser) {
  const request = new Request(`${WEB}/logout`, {
    method: "POST",
    headers: browser.headers({ origin: WEB }),
  });
  const env = seams.env as unknown as Env;
  browser.take(await signOut(request, env, async () => sessions(), "/logout"));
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
  const landed = await landOn(browser, response);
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
    expect(first.response.headers.get("location")).toMatch(
      /^\/games\/drift-vale\?offer=xbox%3A9NDRIFTVALEA&region=us&saved=sent-\d+#saved-games$/,
    );
    expect(first.landed.path).toBe(
      "/games/drift-vale?offer=xbox%3A9NDRIFTVALEA&region=us#saved-games",
    );
    expect(first.response.headers.get("set-cookie")).toMatch(
      /^__Host-two_guest_games_xbox_9NDRIFTVALEA_us=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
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
    const [cookieA, cookieB] = ["xbox_9NDRIFTVALEA_us", "xbox_9NDRIFTVALEB_us"].map(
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
    forged.jar.set("__Host-two_guest_games_xbox_9NDRIFTVALEA_us", {
      value: "%7B%7D.forged",
      lasting: true,
    });
    const signed = new Browser();
    await saveFrom(signed, A);
    const [copied] = [...signed.jar.values()];
    if (copied) forged.jar.set("__Host-two_guest_games_xbox_9NDRIFTVALEB_us", copied);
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
    expect(first.headers.get("set-cookie")).toMatch(/^__Host-two_guest_games_xbox_W5LONG_us=/);

    let full: Response | undefined;
    const kept: string[] = ["W5LONG"];
    for (let i = 0; i < 10 && !full; i++) {
      const response = await saveNamed(`W5FILL${i}`, `Kestrel ${i} `.repeat(30));
      expect(response.status).toBe(303);
      if (response.headers.get("set-cookie")) kept.push(`W5FILL${i}`);
      else full = response;
    }
    expect(full, "the cookie never filled").toBeDefined();
    const landed = await landOn(browser, full!);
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
        /^__Host-two_guest_games_xbox_9NDRIFTVALEA_us=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
      );
      const reopened = await gamePage(start.restart(), B.path);
      expect(savedSection(reopened.html), who).toContain("Drift Vale Standard · PC");

      const removed = await submit(start, reopened.html, "Remove");
      expect(removed.headers.get("set-cookie"), who).toMatch(
        /^__Host-two_guest_games_xbox_9NDRIFTVALEA_us=; Max-Age=0;/,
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
      .map(guestGameKey)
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
      expect(await listed(saves)).toEqual([guestGameKey(A), guestGameKey(E)].sort());

      const mixed = new Browser();
      await saveFrom(mixed, A);
      const [listing, other] = [await gamePage(mixed, A.path), await gamePage(mixed, E.path)];
      await overlap(
        mixed,
        formRequest(mixed, listing.html, "Remove"),
        formRequest(mixed, other.html, SAVE),
        order,
      );
      expect(await listed(mixed)).toEqual([guestGameKey(E)]);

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
      await overlap(removals, removeOne(guestGameKey(A)), removeOne(guestGameKey(E)), order);
      expect(await listed(removals)).toEqual([]);

      const twice = new Browser();
      const [one, two] = [await gamePage(twice, A.path), await gamePage(twice, A.path)];
      await overlap(
        twice,
        formRequest(twice, one.html, SAVE),
        formRequest(twice, two.html, SAVE),
        order,
      );
      expect(await listed(twice)).toEqual([guestGameKey(A)]);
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
    expect(await listed(browser)).toEqual([guestGameKey(E)]);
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
  const chosen = [A, B, E].map(guestGameKey);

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
    await submit(member, offered.html, "Copy chosen games", [guestGameKey(A)]);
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
  const chosen = [A, B, E].map(guestGameKey);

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

  it("sends a first-time visitor through /join back to the offer, with the list kept", async () => {
    const browser = new Browser();
    for (const edition of [A, B]) await saveFrom(browser, edition);
    const jar = new Map(browser.jar);
    seams.env.ROSTER_STORE = async () => [];
    const landing = await signInThrough(
      browser,
      signInLink((await gamePage(browser, B.path)).html),
    );
    expect(landing).toBe("/join?next=%2Fprofile%23saved-games");
    expect(safeNext(new URL(landing, WEB).searchParams.get("next"))).toBe("/profile#saved-games");
    for (const [name, cookie] of jar) expect(browser.jar.get(name)).toEqual(cookie);
    expect(browser.jar.has(SESSION)).toBe(false);
  });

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
    await submit(browser, offered, "Copy chosen games", [guestGameKey(A)]);
    sim().add(MEMBER, "kestrel-run", "wishlist");
    const signedIn = await signedInProfile(browser, "/profile#account-games");
    save("sign-in/sign-out-3-signed-in.html", signedIn);
    expect(text(signedIn)).toContain("Kestrel Run");

    await signOutThrough(browser);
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

// A new sign-in ends the member's other session, so the two browsers take turns. Both run in this
// process over a simulated account: this does not show two real devices.
describe("one member on two browsers that share no storage", () => {
  const SIGN_IN = "/auth/discord?next=/profile";
  const account = () => {
    if (!seams.sim) throw new Error("no simulated account");
    return seams.sim;
  };
  const section = (html: string, id: string) =>
    new RegExp(`<section id="${id}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? "";
  const accountSection = (html: string) => text(section(html, "account-games"));
  const signedOut = (browser: Browser) =>
    expect(signedInProfile(browser, "/profile")).rejects.toMatchObject({ status: 302 });

  /** Save or remove one account edition through the real handler, as this browser's session. */
  async function changeAccount(browser: Browser, edition: typeof A, list: "wishlist" | "none") {
    const request = new Request(`${WEB}/account/games`, {
      method: "POST",
      body: new URLSearchParams({ game: edition.path, list }),
      headers: browser.headers({
        origin: WEB,
        "content-type": "application/x-www-form-urlencoded",
      }),
    });
    const { editions, account: lists } = account();
    const unused = async () => {
      throw new Error("not an edition change");
    };
    const response = await handleAccountGameList(request, seams.env as unknown as Env, {
      principal: async () => (await sessionOf(request)).session?.userId ?? 401,
      find: lists.find,
      saveEdition: async (_member, igdbId, offer) => {
        const { slug } = edition;
        // No edition name, so the profile names each saved edition by its product.
        const unnamed = { edition: null, platform: null, published: true };
        editions.set(offerKey(offer), { ...offer, ...unnamed, igdbId, slug, name: "Drift Vale" });
        return true;
      },
      removeEdition: async (_member, _slug, offer) => {
        editions.delete(offerKey(offer));
      },
      set: unused,
      remove: unused,
      setAlert: unused,
    });
    return response.status;
  }

  it("shows both the account's editions, and each only its own saved list", async () => {
    const [one, two] = [new Browser(), new Browser()];
    for (const edition of [A, B]) await saveFrom(one, edition);
    await signInThrough(one, SIGN_IN);
    expect(await changeAccount(one, A, "wishlist")).toBe(303);
    expect(accountSection(await signedInProfile(one, "/profile"))).toContain(A.productId);

    await signInThrough(two, SIGN_IN);
    const second = await signedInProfile(two, "/profile");
    expect(accountSection(second)).toContain(A.productId);
    expect(savedSection(second)).toBe("");

    // The second sign-in ended the first browser's session: no profile and no account change.
    await signedOut(one);
    expect(await changeAccount(one, B, "wishlist")).toBe(401);
    expect([...account().editions.keys()]).toEqual([offerKey(A)]);

    expect(await changeAccount(two, A, "none")).toBe(303);
    expect(await changeAccount(two, B, "wishlist")).toBe(303);
    await signInThrough(one, SIGN_IN);
    const back = await signedInProfile(one, "/profile");
    expect(accountSection(back)).toContain(B.productId);
    expect(accountSection(back)).not.toContain(A.productId);
    expect(savedSection(back)).toContain("Drift Vale Standard · PC");
    expect(savedSection(back)).toContain("Drift Vale Deluxe · PC");
  });

  it("keeps Not now and Remove to one browser, shares a copy, and signs out only the browser that asked", async () => {
    const [one, two] = [new Browser(), new Browser()];
    for (const edition of [B, A]) await saveFrom(one, edition);
    await signInThrough(one, SIGN_IN);
    expect(await changeAccount(one, B, "wishlist")).toBe(303);
    const offered = await signedInProfile(one, "/profile");
    expect(savedSection(offered)).toContain("Copy to your account?");

    const notNow = /<a[^>]*href="([^"]+)"[^>]*>Not now<\/a>/.exec(offered)?.[1] ?? "";
    const declined = await signedInProfile(one, notNow);
    expect(savedSection(declined)).not.toContain("Copy to your account?");
    expect(accountSection(declined)).toBe(accountSection(offered));

    // The browser and the account both hold edition B. Remove takes it from the browser only.
    const removed = await submit(one, section(declined, "saved-games"), "Remove");
    const after = await signedInProfile(one, removed.headers.get("location") ?? "");
    expect(savedSection(after)).not.toContain("Drift Vale Deluxe · PC");
    expect(savedSection(after)).toContain("Drift Vale Standard · PC");
    expect(accountSection(after)).toContain(B.productId);

    const wishlisted = 'href="/games/drift-vale"';
    expect(section(after, "account-games")).not.toContain(wishlisted);
    await submit(one, after, "Copy chosen games", [guestGameKey(A)]);
    await signInThrough(two, SIGN_IN);
    const second = await signedInProfile(two, "/profile");
    expect(section(second, "account-games")).toContain(wishlisted);
    expect(accountSection(second)).toContain(B.productId);
    expect(savedSection(second)).toBe("");

    // A late sign-out in the first browser leaves the second browser's newer session alone.
    await signOutThrough(one);
    expect(one.jar.has(SESSION)).toBe(false);
    expect(accountSection(await signedInProfile(two, "/profile"))).toContain(B.productId);
    const replayed = two.restart();
    await signOutThrough(two);
    await signedOut(two);
    await signedOut(replayed);
    expect(savedSection((await gamePage(one, A.path)).html)).toContain("Drift Vale Standard · PC");
    expect([...account().editions.keys()]).toEqual([offerKey(B)]);
  });
});

describe("one store product saved in two regions", () => {
  const regions = (data: Record<string, unknown>) =>
    (data.guest as { games: GuestGame[] }).games.map((game) => game.region).sort();
  const both = async () => {
    const browser = new Browser();
    await saveFrom(browser, A);
    await saveFrom(browser, GB);
    return browser;
  };

  it("offers and keeps the UK edition after the US edition is saved", async () => {
    const browser = new Browser();
    await saveFrom(browser, A);
    const uk = await gamePage(browser, GB.path);
    save("regions/1-uk-after-us.html", uk.html);
    expect(text(uk.html)).toContain(SAVE);
    expect(text(uk.html)).not.toContain("This edition is saved in this browser.");
    const { landed } = await saveFrom(browser, GB);
    expect(text(landed.html)).toContain("This edition is saved in this browser.");
    expect(regions((await gamePage(browser.restart(), A.path)).data)).toEqual(["gb", "us"]);
  });

  it("names each region in its row, Remove name and copy choice", async () => {
    const page = await gamePage(await both(), A.path);
    save("regions/2-both.html", page.html);
    expect(savedSection(page.html)).toContain("Drift Vale Standard · PC · US");
    expect(savedSection(page.html)).toContain("Drift Vale Standard · PC · GB");
    expect(page.html).toContain('aria-label="Remove Drift Vale Standard · PC · GB"');
    const profile = await profilePage((await both()).signIn());
    expect(savedSection(profile.html)).toContain("Drift Vale (Standard · PC · US)");
    expect(savedSection(profile.html)).toContain("Drift Vale (Standard · PC · GB)");
  });

  it("saves only a region of two lowercase letters, as the cookie name states it", async () => {
    const browser = new Browser();
    const { html } = await gamePage(browser, GB.path);
    for (const region of ["GB", "gbr", "g", "g_", ""]) {
      const sent = formRequest(browser, html, SAVE);
      const body = new URLSearchParams(await sent.clone().text());
      expect(body.get("region")).toBe("gb");
      body.set("region", region);
      const response = await post({
        request: new Request(sent.url, { method: "POST", body, headers: sent.headers }),
      });
      expect(response.status, region).toBe(400);
      expect(response.headers.getSetCookie(), region).toEqual([]);
    }
  });

  it("removes only the region whose Remove was pressed, in either order", async () => {
    for (const [gone, left] of [
      ["GB", "us"],
      ["US", "gb"],
    ] as const) {
      const browser = await both();
      const { html } = await gamePage(browser, A.path);
      const form = elements(parse(html)).find(
        (el) =>
          el.tagName === "form" &&
          elements(el).some((b) => attr(b, "aria-label")?.endsWith(` · ${gone}`)),
      );
      if (!form) throw new Error(`no Remove for ${gone}`);
      const body = new URLSearchParams();
      for (const input of elements(form).filter((el) => el.tagName === "input"))
        body.append(attr(input, "name") ?? "", attr(input, "value") ?? "");
      const response = await post({
        request: new Request(`${WEB}/saved-games`, {
          method: "POST",
          body,
          headers: browser.headers({
            origin: WEB,
            "content-type": "application/x-www-form-urlencoded",
          }),
        }),
      });
      expect(response.headers.getSetCookie(), gone).toHaveLength(1);
      browser.take(response);
      expect(regions((await gamePage(browser, A.path)).data), gone).toEqual([left]);
    }
  });

  it("carries both regions through sign-in and copies the game once from either choice", async () => {
    const browser = await both();
    const landing = await signInThrough(
      browser,
      signInLink((await gamePage(browser, GB.path)).html),
    );
    const offered = await signedInProfile(browser, landing);
    const boxes = elements(parse(offered))
      .filter((el) => attr(el, "type") === "checkbox" && attr(el, "name") === "offer")
      .map((el) => attr(el, "value") ?? "");
    expect(new Set(boxes).size).toBe(2);
    const jar = new Map(browser.jar);
    for (const choice of [[boxes[1] ?? ""], boxes])
      await submit(browser, offered, "Copy chosen games", choice);
    expect(seams.sim?.state().rows).toEqual([{ memberId: MEMBER, igdbId: 9001, list: "wishlist" }]);
    expect(browser.jar).toEqual(jar);
  });
});

describe("what a save's landing address says later", () => {
  const FAILED = "did not persist";
  /** The address a browser shows once every redirect has been followed. */
  async function landedAt(browser: Browser, edition: typeof A) {
    const { html } = await gamePage(browser, edition.path);
    const response = await submit(browser, html, SAVE);
    return (await landOn(browser, response)).path;
  }
  const later = async (ms: number, work: () => Promise<void>) => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ms);
    try {
      await work();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  };

  it("claims no failure when the edition was removed in another tab, or for someone else", async () => {
    const browser = new Browser();
    const address = await landedAt(browser, A);
    const list = await gamePage(browser, B.path);
    await submit(browser, list.html, "Remove");
    for (const [who, visitor] of [
      ["the same browser", browser],
      ["another person", new Browser()],
    ] as const) {
      const page = await gamePage(visitor, address);
      save(`landing/1-${who.replaceAll(" ", "-")}.html`, page.html);
      expect(text(page.html), who).not.toContain(FAILED);
      expect(text(page.html), who).toContain(SAVE);
    }
  });

  it("says a blocked save failed right after it, and says nothing a minute later", async () => {
    const blocked = new Browser(true);
    const address = await landedAt(blocked, A);
    expect(text((await gamePage(blocked, address, "same-origin")).html)).toContain(
      "Your save did not persist, so nothing is saved in this browser. It may be blocking cookies for this site.",
    );
    await later(61_000, async () => {
      for (const visitor of [blocked, new Browser()])
        expect(text((await gamePage(visitor, address, "same-origin")).html)).not.toContain(FAILED);
    });
  });

  it("claims no failure to someone who opens a result's own address at once", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const result of ["sent", "full"]) {
      const address = `${A.path}&saved=${result}-${now}`;
      expect(text((await gamePage(new Browser(), address, "same-origin")).html)).toContain(FAILED);
      for (const site of ["none", "cross-site", "same-site"]) {
        const page = await gamePage(new Browser(), address, site);
        expect(text(page.html), `${result} ${site}`).not.toContain(FAILED);
        expect(text(page.html), `${result} ${site}`).toContain(SAVE);
      }
    }
  });

  it("ignores a result it did not write", async () => {
    for (const saved of ["xbox:9NDRIFTVALEA", "sent-9999999999", "full-0", "lost-1", "sent-", ""]) {
      const address = `${A.path}&saved=${encodeURIComponent(saved)}`;
      const page = await gamePage(new Browser(), address, "same-origin");
      expect(text(page.html), saved).not.toContain(FAILED);
    }
  });
});

describe("saved editions signed before the session secret changed", () => {
  const send = async (browser: Browser, productId: string, name: string, region = "us") => {
    const response = await post({
      request: new Request(`${WEB}/saved-games`, {
        method: "POST",
        body: new URLSearchParams({
          intent: "save",
          game: `/games/${A.slug}`,
          offer: `xbox:${productId}`,
          region,
          name,
          edition: "",
          platform: "",
        }),
        headers: browser.headers({
          origin: WEB,
          "content-type": "application/x-www-form-urlencoded",
        }),
      }),
    });
    browser.take(response);
    return response;
  };
  /** Saves editions until the next one is refused for room. */
  async function fill(browser: Browser, prefix: string) {
    for (let i = 0; i < 20; i++) {
      const response = await send(browser, `${prefix}${i}`, "Kestrel Run ".repeat(20));
      if (!response.headers.get("set-cookie")) return;
    }
    throw new Error("the list never filled");
  }
  const rotate = () => {
    seams.env.SESSION_SECRET = "synthetic-secret-after-rotation";
  };
  const products = async (browser: Browser) =>
    ((await gamePage(browser, A.path)).data.guest as { games: GuestGame[] }).games.map(
      (game) => game.productId,
    );
  const size = (browser: Browser) =>
    [...browser.jar].reduce((sum, [name, { value }]) => sum + name.length + value.length + 2, 0);

  it("saves again over a list full of unreadable cookies and blames nothing", async () => {
    const browser = new Browser();
    await fill(browser, "OLD");
    rotate();
    expect(await products(browser)).toEqual([]);
    const { landed } = await saveFrom(browser, A);
    save("rotation/1-saved-after-rotation.html", landed.html);
    expect(text(landed.html)).not.toContain("did not persist");
    expect(text(landed.html)).not.toContain("blocking cookies");
    expect(await products(browser)).toEqual([A.productId]);
    expect(size(browser)).toBeLessThanOrEqual(3_800);
  });

  it("keeps every readable save while it clears unreadable ones, then refuses for room", async () => {
    const browser = new Browser();
    for (const id of ["OLD0", "OLD1", "OLD2"]) await send(browser, id, "Kestrel Run ".repeat(20));
    rotate();
    await send(browser, "NEW0", "Drift Vale");
    // There was still room, so nothing else was touched.
    expect([...browser.jar.keys()].filter((name) => name.includes("OLD"))).toHaveLength(3);
    await fill(browser, "MORE");
    const kept = await products(browser);
    expect(kept).toContain("NEW0");
    expect(kept.length).toBeGreaterThan(3);
    expect([...browser.jar.keys()].filter((name) => name.includes("OLD"))).toEqual([]);
    const jar = new Map(browser.jar);
    const refused = await send(browser, "LAST", "Kestrel Run ".repeat(20));
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(browser.jar).toEqual(jar);
    const landed = await landOn(browser, refused);
    expect(savedSection(landed.html)).toContain("There is no room for that edition");
    expect(savedSection(landed.html)).toContain("The games below are still saved.");
  });

  it("replaces an unreadable copy of the same edition", async () => {
    const browser = new Browser();
    await saveFrom(browser, A);
    rotate();
    const { response } = await saveFrom(browser, A);
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(browser.jar.size).toBe(1);
    expect(await products(browser)).toEqual([A.productId]);
  });

  it("keeps a new save that replaces its own unreadable cookie in a full list", async () => {
    const browser = new Browser();
    await send(browser, "SAME", "Drift Vale");
    await fill(browser, "OLD");
    rotate();
    // The game has a longer name now, so this save needs the others' room.
    const response = await send(browser, "SAME", "Kestrel Run ".repeat(40));
    expect(response.headers.getSetCookie().length).toBeGreaterThan(2);
    expect(await products(browser)).toEqual(["SAME"]);
  });

  it("names room, not blocked cookies, for one edition too long to fit", async () => {
    const browser = new Browser();
    const refused = await send(browser, "HUGE", "\u6f22".repeat(500));
    expect(refused.status).toBe(303);
    expect(refused.headers.getSetCookie()).toEqual([]);
    const landed = await landOn(browser, refused);
    expect(savedSection(landed.html)).toContain("There is no room for that edition");
    expect(savedSection(landed.html)).not.toContain("blocking cookies");
  });
});

describe("Kit hook dispatch of /saved-games", () => {
  it.each([
    [ON, 303],
    [{ ...ON, ACCOUNT_GAME_LISTS_ENABLED: undefined }, 404],
  ])("routes the save to Kit only with the account lists flag (%#)", async (flags, status) => {
    const request = new Request(`${WEB}/saved-games`, { method: "POST", headers: { origin: WEB } });
    const route = vi.fn(async () => new Response(null, { status: 303 }));
    const resolveUnmatched = vi.fn(async () => new Response("Not found", { status: 404 }));
    const response = await dispatchHookRequest(
      {
        request,
        url: new URL(request.url),
        route: { id: "/saved-games" },
        isDataRequest: false,
        locals: {},
      },
      { appUrl: WEB, apiFamilies: [kitGuestGamesFamily(flags)], resolveUnmatched, resolve: route },
    );
    expect(response.status).toBe(status);
    expect(route).toHaveBeenCalledTimes(status === 303 ? 1 : 0);
  });

  it("is registered in the production Kit hook", () => {
    const hook = readFileSync(join(root, "web/src/hooks.server.ts"), "utf8");
    expect(hook).toContain("      kitGuestGamesFamily(env),\n");
  });
});

/** `web_throttle_hits` as the per-client form budget writes it: a bucket and a time, nothing else. */
function throttleCounter() {
  const rows: { bucket: string; at: number }[] = [];
  let now = 0;
  let fault: "throw" | "busy" | "prune" | null = null;
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("SELECT count(*)")) {
      if (fault === "throw") throw new Error("synthetic throttle store outage");
      if (fault === "busy")
        throw Object.assign(new Error("synthetic lock timeout"), { code: "55P03" });
      const live = rows.filter((r) => r.bucket === values[0] && r.at > now - 60_000);
      const oldest = Math.min(...live.map((r) => r.at));
      return [
        { n: live.length, wait: live.length ? Math.ceil((oldest + 60_000 - now) / 1000) : 1 },
      ];
    }
    if (query.includes("INSERT INTO web_throttle_hits"))
      rows.push({ bucket: String(values[0]), at: now });
    if (query.includes("DELETE FROM web_throttle_hits")) {
      if (fault === "prune") throw new Error("synthetic cleanup failure");
      const cutoff = now - Number(values[0]) * 60_000;
      rows.splice(0, rows.length, ...rows.filter((r) => r.at >= cutoff));
    }
    return [];
  };
  return {
    rows,
    store: async () => withThrottleTx(sql as unknown as Sql),
    wait: (seconds: number) => {
      now += seconds * 1000;
    },
    fail: (next: typeof fault) => {
      fault = next;
    },
  };
}

/** The same request as `address` sends it; documentation-range addresses only. */
const from = (address: string, request: Request) => {
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", address);
  return new Request(request, { headers });
};

async function sendFrom(address: string, browser: Browser, html: string, button: string) {
  const response = await post({ request: from(address, formRequest(browser, html, button)) });
  browser.take(response);
  return response;
}

/** Everything the code under test writes to the console while `run` runs. */
async function logsOf(run: () => Promise<void>) {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args) => {
      lines.push(JSON.stringify(args.map((a) => (a instanceof Error ? a.message : a))));
    }),
  );
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

/** Nothing that names the person, their address, their browser or their games. */
const PERSONAL = [
  /192\.0\.2\./,
  /198\.51\.100\./,
  /2001:db8/i,
  new RegExp(MEMBER),
  /__Host-/,
  /9NDRIFTVALE/,
  /drift-vale/i,
  /synthetic-w5/,
];

describe("saving and removing spend the site's per-client form budget", () => {
  let counter: ReturnType<typeof throttleCounter>;
  const account = () => {
    if (!seams.sim) throw new Error("no simulated account");
    return seams.sim;
  };
  beforeEach(() => {
    counter = throttleCounter();
    seams.env.THROTTLE_STORE = counter.store;
    seams.lookups = 0;
  });
  const savedGames = () => counter.rows.filter((r) => r.bucket.startsWith("saved-games:"));

  /** Spend one address's whole budget with saves the list already has. */
  async function spend(
    address: string,
    browser: Browser,
    html: string,
    times = WRITE_THROTTLE_PER_MINUTE,
  ) {
    for (let i = 0; i < times; i++)
      expect((await sendFrom(address, browser, html, SAVE)).status, `save ${i + 1}`).toBe(303);
  }

  it("shares one budget across save and remove, signed in or not, and refuses with a wait, changing and logging nothing", async () => {
    const address = "198.51.100.50";
    const people = [new Browser(), new Browser().signIn()];
    const page = await gamePage(new Browser(), A.path);
    // Each person toggles edition A: save, remove, save, ... until the address has spent 30.
    for (let i = 0; i < WRITE_THROTTLE_PER_MINUTE; i++) {
      const person = people[i % 2]!;
      const listed = person.jar.has("__Host-two_guest_games_xbox_9NDRIFTVALEA_us");
      const html = listed ? (await gamePage(person, A.path)).html : page.html;
      const response = await sendFrom(address, person, html, listed ? "Remove" : SAVE);
      expect(response.status, `request ${i + 1}`).toBe(303);
    }
    expect(savedGames().map((r) => r.bucket)).toEqual(
      Array(WRITE_THROTTLE_PER_MINUTE).fill(`saved-games:${address}`),
    );
    const [visitor, member] = people as [Browser, Browser];
    const jars = people.map((p) => new Map(p.jar));
    const [state, calls] = [account().state(), account().calls.length];
    const [visitorPage, memberPage] = [
      await gamePage(visitor, A.path),
      await gamePage(member, B.path),
    ];
    const refused: Response[] = [];
    const logs = await logsOf(async () => {
      refused.push(await sendFrom(address, visitor, visitorPage.html, "Remove"));
      refused.push(await sendFrom(address, member, memberPage.html, SAVE));
    });
    for (const response of refused) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(text(await response.text())).toContain("Wait a moment and try again");
    }
    expect(people.map((p) => p.jar)).toEqual(jars);
    expect(account().state()).toEqual(state);
    expect(account().calls.length).toBe(calls);
    expect(seams.lookups, "save and remove never ask who the member is").toBe(0);
    expect(savedGames()).toHaveLength(WRITE_THROTTLE_PER_MINUTE);
    expect(logs.filter((line) => PERSONAL.some((p) => p.test(line)))).toEqual([]);
  });

  it("keeps serving other addresses, shares one budget per address, and recovers after the window", async () => {
    const flooder = new Browser();
    const { html } = await gamePage(flooder, A.path);
    await spend("203.0.113.7", flooder, html);
    const neighbour = new Browser();
    const page = await gamePage(neighbour, A.path);
    expect((await sendFrom("203.0.113.7", neighbour, page.html, SAVE)).status).toBe(429);
    for (const address of ["198.51.100.20", "2001:db8:5::1", "203.0.113.8"]) {
      const other = new Browser();
      const own = await gamePage(other, A.path);
      expect((await sendFrom(address, other, own.html, SAVE)).status, address).toBe(303);
      expect([...other.jar.keys()], address).toEqual([
        "__Host-two_guest_games_xbox_9NDRIFTVALEA_us",
      ]);
    }
    const v6 = new Browser();
    const v6page = await gamePage(v6, A.path);
    await spend("2001:db8:7:7::a", v6, v6page.html);
    expect((await sendFrom("2001:db8:7:7::b", new Browser(), v6page.html, SAVE)).status).toBe(429);
    expect((await sendFrom("2001:db8:7:8::a", new Browser(), v6page.html, SAVE)).status).toBe(303);
    counter.wait(61);
    const retried = await sendFrom("203.0.113.7", neighbour, page.html, SAVE);
    expect(retried.status).toBe(303);
    expect([...neighbour.jar.keys()]).toEqual(["__Host-two_guest_games_xbox_9NDRIFTVALEA_us"]);
  });

  it("spends nothing on refusals that come first: disabled, cross-site, oversized and unknown", async () => {
    const browser = new Browser();
    const { html } = await gamePage(browser, A.path);
    const address = "192.0.2.12";
    const request = () => from(address, formRequest(browser, html, SAVE));
    const crossSite = new Headers(request().headers);
    crossSite.set("origin", "https://evil.example");
    expect((await post({ request: new Request(request(), { headers: crossSite }) })).status).toBe(
      403,
    );
    const big = new Request(`${WEB}/saved-games`, {
      method: "POST",
      body: new URLSearchParams({ intent: "save", name: "x".repeat(9_000) }),
      headers: { origin: WEB, "content-type": "application/x-www-form-urlencoded" },
    });
    expect((await post({ request: from(address, big) })).status).toBe(400);
    const unknown = new Request(`${WEB}/saved-games`, {
      method: "POST",
      body: new URLSearchParams({ intent: "share" }),
      headers: { origin: WEB, "content-type": "application/x-www-form-urlencoded" },
    });
    expect((await post({ request: from(address, unknown) })).status).toBe(400);
    delete seams.env.ACCOUNT_GAME_LISTS_ENABLED;
    expect((await post({ request: request() })).status).toBe(404);
    expect(savedGames()).toEqual([]);
    expect(browser.jar.size).toBe(0);
  });

  it("leaves copy to its own limits: copy spends nothing here and still works on a spent budget", async () => {
    const member = new Browser().signIn();
    await saveFrom(member, B);
    const offered = await profilePage(member);
    await spend("192.0.2.13", new Browser(), (await gamePage(new Browser(), A.path)).html);
    const before = savedGames().length;
    const copied = await sendFrom("192.0.2.13", member, offered.html, "Copy chosen games");
    expect(copied.status).toBe(303);
    expect(savedGames()).toHaveLength(before);
    expect(seams.lookups).toBe(1);
  });

  it("keeps the outage rules: a missing or failing store allows, a busy bucket briefly refuses, failed cleanup keeps the verdict", async () => {
    const browser = new Browser();
    const page = (await gamePage(browser, A.path)).html;
    const logs = await logsOf(async () => {
      seams.env.THROTTLE_STORE = async () => null;
      expect(
        (await sendFrom("192.0.2.20", new Browser(), page, SAVE)).status,
        "missing store",
      ).toBe(303);
      seams.env.THROTTLE_STORE = counter.store;
      counter.fail("throw");
      expect(
        (await sendFrom("192.0.2.20", new Browser(), page, SAVE)).status,
        "failing store",
      ).toBe(303);
      counter.fail("busy");
      const busy = await sendFrom("192.0.2.20", browser, page, SAVE);
      expect(busy.status, "busy bucket").toBe(429);
      expect(busy.headers.get("retry-after")).toBe("1");
      expect(busy.headers.getSetCookie()).toEqual([]);
      counter.fail("prune");
      expect(
        (await sendFrom("192.0.2.20", browser, page, SAVE)).status,
        "cleanup fails, admitted",
      ).toBe(303);
      await spend("192.0.2.21", new Browser(), page);
      expect(
        (await sendFrom("192.0.2.21", new Browser(), page, SAVE)).status,
        "cleanup fails, refused",
      ).toBe(429);
      counter.fail(null);
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(logs.filter((line) => PERSONAL.some((p) => p.test(line)))).toEqual([]);
  });

  it("stores only the category, the address key and the time, and later checks clean up rows older than five minutes", async () => {
    const browser = new Browser().signIn();
    const { landed } = await saveFrom(browser, A);
    await sendFrom("192.0.2.30", browser, landed.html, "Remove");
    await sendFrom("2001:db8:9:9::1", browser, (await gamePage(browser, B.path)).html, SAVE);
    expect(counter.rows.every((r) => Object.keys(r).join() === "bucket,at")).toBe(true);
    expect(new Set(savedGames().map((r) => r.bucket))).toEqual(
      new Set(["saved-games:anon", "saved-games:192.0.2.30", "saved-games:2001:db8:9:9::/64"]),
    );
    counter.wait(6 * 60);
    const fresh = new Browser();
    await sendFrom("192.0.2.31", fresh, (await gamePage(fresh, A.path)).html, SAVE);
    counter.wait(30);
    const later = new Browser();
    await sendFrom("192.0.2.32", later, (await gamePage(later, A.path)).html, SAVE);
    expect(savedGames().map((r) => r.bucket)).toEqual([
      "saved-games:192.0.2.31",
      "saved-games:192.0.2.32",
    ]);
  });
});

const throttleDatabase = authTestDatabaseUrl();

describe.skipIf(!throttleDatabase)("the saved-games budget on a disposable Postgres", () => {
  let sql: ReturnType<typeof postgres>;
  beforeAll(() => {
    sql = postgres(String(throttleDatabase), { max: 2, onnotice: () => {} });
  });
  afterAll(() => sql?.end());
  beforeEach(async () => {
    await sql`DELETE FROM web_throttle_hits WHERE bucket LIKE 'saved-games:%'`;
    seams.env.THROTTLE_STORE = async () => sql as unknown as Sql;
  });
  const buckets = async () =>
    (
      await sql`SELECT DISTINCT bucket FROM web_throttle_hits WHERE bucket LIKE 'saved-games:%' ORDER BY bucket`
    ).map((r) => r.bucket);

  it("stores a bucket and a time per request, refuses both actions past the budget, and recovers", async () => {
    const columns = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'web_throttle_hits' ORDER BY ordinal_position`;
    expect(columns.map((c) => c.column_name)).toEqual(["id", "bucket", "at"]);
    const member = new Browser().signIn();
    const { landed } = await saveFrom(member, A);
    const other = await gamePage(member, B.path);
    for (let i = 0; i < WRITE_THROTTLE_PER_MINUTE; i++)
      expect((await sendFrom("192.0.2.30", member, other.html, SAVE)).status).toBe(303);
    const jar = new Map(member.jar);
    expect((await sendFrom("192.0.2.30", member, other.html, SAVE)).status).toBe(429);
    expect((await sendFrom("192.0.2.30", member, landed.html, "Remove")).status).toBe(429);
    expect(member.jar).toEqual(jar);
    const neighbour = new Browser();
    const page = await gamePage(neighbour, A.path);
    expect((await sendFrom("198.51.100.31", neighbour, page.html, SAVE)).status).toBe(303);
    expect(await buckets()).toEqual([
      "saved-games:192.0.2.30",
      "saved-games:198.51.100.31",
      "saved-games:anon",
    ]);
    await sql`UPDATE web_throttle_hits SET at = at - interval '61 seconds' WHERE bucket = 'saved-games:192.0.2.30'`;
    const retried = await sendFrom("192.0.2.30", member, landed.html, "Remove");
    expect(retried.status).toBe(303);
    expect(member.jar.has("__Host-two_guest_games_xbox_9NDRIFTVALEA_us")).toBe(false);
  });

  it("cleans up rows older than five minutes on a later check and keeps fresh rows", async () => {
    const send = async (address: string) => {
      const browser = new Browser();
      return sendFrom(address, browser, (await gamePage(browser, A.path)).html, SAVE);
    };
    await send("192.0.2.40");
    await send("192.0.2.41");
    await sql`UPDATE web_throttle_hits SET at = now() - interval '6 minutes' WHERE bucket = 'saved-games:192.0.2.40'`;
    await send("192.0.2.42");
    let stale = 1;
    for (let i = 0; i < 30 && stale; i++) {
      [{ stale }] = await sql`SELECT count(*)::int AS stale FROM web_throttle_hits
        WHERE bucket LIKE 'saved-games:%' AND at < now() - interval '5 minutes'`;
      if (stale) await new Promise((done) => setTimeout(done, 100));
    }
    expect(stale).toBe(0);
    expect(await buckets()).toEqual(["saved-games:192.0.2.41", "saved-games:192.0.2.42"]);
  });

  it("briefly refuses while another request holds the address's bucket (55P03), then admits", async () => {
    const holder = postgres(String(throttleDatabase), { max: 1, onnotice: () => {} });
    const browser = new Browser();
    const { html } = await gamePage(browser, A.path);
    try {
      let release = () => {};
      const held = new Promise<void>((done) => {
        release = done;
      });
      let locked = () => {};
      const ready = new Promise<void>((done) => {
        locked = done;
      });
      const holding = holder.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"web-throttle:saved-games:192.0.2.60"}, 0))`;
        locked();
        await held;
      });
      await ready;
      const busy = await sendFrom("192.0.2.60", browser, html, SAVE);
      release();
      await holding;
      expect(busy.status).toBe(429);
      expect(busy.headers.get("retry-after")).toBe("1");
      expect(busy.headers.getSetCookie()).toEqual([]);
      expect(browser.jar.size).toBe(0);
      expect((await sendFrom("192.0.2.60", browser, html, SAVE)).status).toBe(303);
    } finally {
      await holder.end();
    }
  });
});
