import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountGameLists, GameListKind } from "../src/games/account-lists";
import type { GuestCopyAccount } from "../src/games/guest-games";
import { kitGuestGamesFamily } from "../src/games/guest-games-route";
import { offerKey } from "../src/games/offer-selection";
import { dispatchHookRequest } from "../src/route-ownership";
import examples from "./fixtures/two/examples.json";
import { htmlText as text } from "./helpers/html-text";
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
const labels = examples.match.map((s) => [offerKey(s), s] as const);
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
  return body ? Response.json(body) : new Response(null, { status: 404 });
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
    set: async (memberId, igdbId, list) => {
      calls.push(["set", memberId, igdbId, list]);
      if (!users.has(memberId) || !byId(igdbId)) return false;
      rows.set(`${memberId}:${igdbId}`, { memberId, igdbId, list });
      return true;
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
const seams: { env: Record<string, unknown>; labels: typeof labels; sim?: Sim } = {
  env: {},
  labels,
};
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
    [/\/offer-labels$/, `export const OFFER_LABELS = new Map(globalThis.${KEY}.labels);`],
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
      `export const accountMember = async (request) =>
         (request.headers.get("cookie") ?? "").includes("${SESSION}=member") ? "${MEMBER}" : 401;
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

/** Submit the rendered form whose button reads `button`, as the browser would. */
async function submit(browser: Browser, html: string, button: string, checked: string[] = []) {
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
  const action = new URL(attr(form, "action") ?? "", WEB);
  const response = await post({
    request: new Request(action, {
      method: "POST",
      body,
      headers: browser.headers({
        origin: WEB,
        "content-type": "application/x-www-form-urlencoded",
      }),
    }),
  });
  browser.take(response);
  return response;
}

const savedSection = (html: string) =>
  text(/<section id="saved-games"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "");
const SAVE = "Save this edition in this browser";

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
      /^__Host-two_guest_games=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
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
    expect(savedSection(landed.html)).toContain("Your save did not persist.");
    expect(text(landed.html)).toContain("Edition Deluxe Platform PC");
    expect(text(landed.html)).toContain(SAVE);

    const forged = new Browser();
    forged.jar.set("__Host-two_guest_games", { value: "%5B%5D.forged", lasting: true });
    expect((await gamePage(forged, A.path)).data.guest).toMatchObject({
      games: [],
      persisted: true,
    });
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
    expect(sim().calls.filter(([op]) => op === "set")).toEqual([
      ["set", MEMBER, 9001, "wishlist"],
      ["set", MEMBER, 9002, "wishlist"],
    ]);
    expect(new Set(sim().calls.map(([op]) => op))).toEqual(new Set(["read", "find", "set"]));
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
