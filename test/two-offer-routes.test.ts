import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { parse } from "parse5";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gameOfferHref } from "../src/games/offer-selection";
import examples from "./fixtures/two/examples.json";
import friday from "./fixtures/two/friday.json";
import groups from "./fixtures/two/groups.json";
import { withA1Identity } from "./helpers/a1-identity";
import { htmlText } from "./helpers/html-text";
import { attr, elements } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

const ENV_KEY = "__twoOfferRoutes";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = "https://web.example.test";
const API = "https://gda.example.test";
const NOON = new Date("2026-12-01T12:00:00.000Z");
const NO_GROUPS = async () => ({ data: [] });
/** The group feed the game page reads, by Game Data API game id; tests swap in B1's cases. */
let groupFeed: (gameId: string) => Promise<unknown> = NO_GROUPS;

// Game Data API responses recorded by A2 at noon UTC for Drift Vale (A-D) and its namesake (E).
const recorded = new Map(
  readFileSync(join(root, "test/fixtures/two/a2-noon-prices.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { path: string; body: unknown })
    .map(({ path, body }) => [path, body]),
);

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}
const games = examples.games.map((game, i) => ({ ...game, igdbId: i + 1 }));
const gameById = (id: string) =>
  found(
    games.find((g) => g.id === id),
    id,
  );
const kestrel = gameById(examples.alert.gameId);
const platformName: Record<string, string> = { pc: "PC", console: "Console" };
const editionName: Record<string, string> = { standard: "Standard", deluxe: "Deluxe" };
const usd = (minor: number) => `USD ${(minor / 100).toFixed(2)}`;

/** The Steam quote the alert example is on; each test picks one of its two updates. */
let alertUpdate = examples.alert.updates[1]!;
/** Set to make the API name the alert app without a current price, as A2 captured it. */
let unpriced: "no_price" | "unavailable" | "stale" | null = null;
/** Off to answer as Game Data API did before it named an offer's edition and platform. */
let named = true;
const steamQuote = (appId: string) => {
  if (unpriced && appId === examples.alert.productId) {
    const checked = examples.alert.updates[1]!.observedAt;
    return { region: "us", status: unpriced, price: null, checkedAt: checked, changedAt: checked };
  }
  const quoted = appId === examples.alert.productId;
  const { observedAt, quote } = quoted
    ? alertUpdate
    : { observedAt: NOON.toISOString(), quote: { initialMinor: 1000, finalMinor: 500 } };
  return {
    region: "us",
    status: "priced" as const,
    price: {
      currency: "USD",
      exponent: 2,
      initialMinor: quote.initialMinor,
      finalMinor: quote.finalMinor,
    },
    checkedAt: observedAt,
    changedAt: observedAt,
  };
};

let requested: string[] = [];
/** The store offers the catalog lists on every game page, and the game's own Steam app. */
let catalogOffers: ReturnType<typeof dealRow>[] = [];
let steamAppId: number | null = null;

/** A local Game Data API. Anything it does not serve is a 404, as for an untracked app. */
async function gameDataApi(input: string | URL | Request): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = `${url.pathname}${url.search}`;
  requested.push(path);
  const lookup = /^\/v1\/games\/external\/igdb\/(\d+)$/.exec(url.pathname)?.[1];
  const game = games.find((g) => String(g.igdbId) === lookup);
  if (game) {
    const { id, slug, name, igdbId } = game;
    return Response.json({
      data: { id, slug, external_ids: { igdb: [String(igdbId)] }, display: { name } },
    });
  }
  const prices = (body: unknown) => Response.json(named ? withA1Identity(body) : body);
  if (recorded.has(path)) return prices(recorded.get(path));
  if (path === `/v1/games/${kestrel.id}/prices?region=us`) {
    const { store, productId } = examples.alert;
    return prices({
      data: { id: kestrel.id, offers: [{ store, productId, ...steamQuote(productId) }] },
    });
  }
  const single = /^\/v1\/prices\/steam\/(\d+)(\/history)?$/.exec(url.pathname);
  if (single) {
    const [, productId, history] = single;
    const quote = steamQuote(productId!);
    const { changedAt: observedAt, status, price } = quote;
    return Response.json(
      history
        ? {
            store: "steam",
            productId,
            region: "us",
            next: null,
            changes: [{ observedAt, status, price, provenance: { store: "steam" } }],
          }
        : { store: "steam", productId, prices: [quote] },
    );
  }
  if (url.pathname === "/v1/prices/steam") {
    const items = url.searchParams
      .get("ids")!
      .split(",")
      .map((productId) => ({ store: "steam", productId, prices: [steamQuote(productId)] }));
    return Response.json({ store: "steam", region: "us", items });
  }
  return new Response(null, { status: 404 });
}

/** One synthetic catalog deal row, as the /deals query returns it. */
function dealRow(slug: string, name: string, store: "steam" | "humble-bundle", product: string) {
  const steam = store === "steam";
  return {
    id: `d0000000-0000-4000-8000-0000000000${product.slice(-2)}`,
    game: name,
    slug,
    cover_url: null,
    name: steam ? "Steam" : "Humble Bundle",
    storeKey: store,
    network: steam ? "steam" : "humble",
    enabled: true,
    affiliateTag: "two-store",
    utmTemplate: null,
    linkMethod: steam ? "none" : "param",
    paramName: steam ? null : "partner",
    linkTemplate: null,
    productHosts: ["store.steampowered.com", "www.humblebundle.com"],
    product_url: steam
      ? `https://store.steampowered.com/app/${product}/`
      : `https://www.humblebundle.com/store/${product}`,
    affiliate_url: null,
    currency: "USD",
    price_minor: 2400,
    historical_low_cents: null as number | null,
    is_historical_low: false,
    observed_at: "2026-12-01T08:00:00.000Z",
    valid_until: "2026-12-02T08:00:00.000Z",
  };
}
const dealRows = [
  dealRow(kestrel.slug, kestrel.name, "steam", examples.alert.productId),
  dealRow("drift-vale", "Drift Vale", "steam", "9900011"),
  dealRow("drift-vale-2", "Drift Vale", "steam", "9900012"),
  dealRow(kestrel.slug, kestrel.name, "humble-bundle", "kestrel-run-13"),
];
let listedDeals = dealRows;

const db = drizzle(async (sql: string, params: unknown[]) => {
  if (sql.includes("CROSS JOIN LATERAL")) return { rows: listedDeals };
  const game = games.find((g) => params.includes(g.slug));
  if (!game || !sql.includes("cover_url")) return { rows: [] };
  const row = {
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
    offers: catalogOffers,
    steam_app_id: steamAppId,
  };
  return { rows: [row] };
});

type Load = (event: unknown) => Promise<Record<string, unknown>>;
let loadGame: Load;
let loadDeals: Load;
let renderGame: RenderPage;
let renderDeals: RenderPage;
const cleanups: Array<() => void> = [];
let env: Record<string, unknown>;
const views = process.env.A2R_VIEWS_DIR;
const sums: string[] = [];

beforeAll(async () => {
  env = {};
  (globalThis as Record<string, unknown>)[ENV_KEY] = {
    env,
    groups: (gameId: string) => groupFeed(gameId),
  };
  const scratch = mkdtempSync(join(tmpdir(), "two-offer-routes-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const outfile = join(scratch, "loads.mjs");
  const route = (path: string) => JSON.stringify(join(root, "web/src/routes", path));
  const stubs: [RegExp, string][] = [
    [
      /^cloudflare:workers$/,
      `export const env = globalThis.${ENV_KEY}.env; export const waitUntil = () => {};`,
    ],
    [
      /^@sveltejs\/kit$/,
      `export const error = (status, message) => { throw Object.assign(new Error(message), { status }); };
       export const redirect = error;`,
    ],
    [/\/group-feed$/, `export const readGroupFeed = (id) => globalThis.${ENV_KEY}.groups(id);`],
  ];
  await build({
    stdin: {
      contents: `export { load as game } from ${route("games/[slug]/+page.server.ts")};
        export { load as deals } from ${route("deals/+page.server.ts")};`,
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
        name: "two-offer-routes-stubs",
        setup(plugin) {
          for (const [filter, contents] of stubs) {
            plugin.onResolve({ filter }, () => ({ path: filter.source, namespace: "stub" }));
            plugin.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) =>
              path === filter.source ? { contents, loader: "js" } : undefined,
            );
          }
        },
      },
    ],
  });
  const loads = (await import(pathToFileURL(outfile).href)) as { game: Load; deals: Load };
  [loadGame, loadDeals] = [loads.game, loads.deals];
  const gamePage = await createKitSsrRenderer("web/src/routes/games/[slug]/+page.svelte", {
    css: "injected",
  });
  const dealsPage = await createKitSsrRenderer("web/src/routes/deals/+page.svelte", {
    css: "injected",
  });
  cleanups.push(gamePage.cleanup, dealsPage.cleanup);
  [renderGame, renderDeals] = [gamePage.renderPage, dealsPage.renderPage];
}, 120_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
  vi.stubGlobal("fetch", gameDataApi);
  vi.spyOn(console, "info").mockImplementation(() => {});
  requested = [];
  catalogOffers = [];
  steamAppId = null;
  alertUpdate = examples.alert.updates[1]!;
  unpriced = null;
  named = true;
  listedDeals = dealRows;
  groupFeed = NO_GROUPS;
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, {
    APP_URL: WEB,
    IGDB_GAMES_ENABLED: "true",
    DEALS_HUB_ENABLED: "true",
    GDA_ENABLED: "true",
    GDA_API_URL: API,
    GDA_API_KEY: "synthetic-key",
    ADMIN_DB: db,
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const cleanup of cleanups) cleanup();
  delete (globalThis as Record<string, unknown>)[ENV_KEY];
  if (views) writeFileSync(join(views, "SHA256SUMS"), sums.join(""));
});

const text = htmlText;

/** Run a route's load and render its page, as one visit. */
async function visit(load: Load, render: RenderPage, path: string, slug?: string) {
  const url = new URL(path, WEB);
  const data = await load({
    params: { slug },
    url,
    locals: { requestId: "r1" },
    request: new Request(url),
    setHeaders: () => undefined,
    isDataRequest: false,
  });
  return render(data);
}

function save(name: string, html: string) {
  if (!views) return;
  mkdirSync(views, { recursive: true });
  writeFileSync(join(views, `${name}.html`), html);
  sums.push(`${createHash("sha256").update(html).digest("hex")}  ${name}.html\n`);
}

/** The game page a path opens, and the text of its selected offer section. */
async function gamePage(path: string, view?: string) {
  const slug = new URL(path, WEB).pathname.replace(/^\/games\//, "");
  const html = await visit(loadGame, renderGame, path, slug);
  if (view) save(view, html);
  const section = /<section class="selected-offer[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
  return { html, heading: /<h1[^>]*>(.*?)<\/h1>/.exec(html)?.[1], shown: text(section) };
}

const offerPath = (slug: string, offer: { store: string; productId: string }) =>
  `/games/${slug}?offer=${offer.store}:${offer.productId}&region=us`;

describe("/games/[slug] shows the offer Game Data API quotes", () => {
  const priceText: Record<string, (minor: number | null) => string> = {
    free: () => "Free now",
    priced: (minor) => usd(found(minor ?? undefined, "price")),
    missing: () => "Unavailable",
    expired: () => "No current price. The last offer has expired.",
  };

  it.each(examples.match)("case $case", async (s) => {
    const game = gameById(s.gameId);
    const { heading, shown, html } = await gamePage(offerPath(game.slug, s), `case-${s.case}`);
    const price = found(priceText[s.expected.state], s.expected.state)(s.expected.finalMinor);
    expect(heading).toBe(game.name);
    expect(shown).toContain(
      `Edition ${editionName[s.edition]} Platform ${platformName[s.platform]} Store Xbox · US Price ${price}`,
    );
    expect(html).toContain(`data-state="${s.expected.state}"`);
    const current = s.expected.state === "free" || s.expected.state === "priced";
    expect(shown.includes("Checked Dec 1, 2026, 12:00 PM UTC")).toBe(current);
    expect(requested).toContain(`/v1/games/${s.gameId}/prices?region=us`);
    expect(html).toContain(`href="/join?source=seo_game_${game.slug}"`);
    expect(text(html)).toContain("There are no other verified offers for this game right now.");
    const linked = await gamePage(gameOfferHref(game.slug, s), `case-${s.case}-linked`);
    expect(linked.shown).toBe(shown);
  });

  /** Case B's page when Game Data API answers with these offers, for this game. */
  async function caseB(offers: (b: object) => object[], gameId?: string) {
    const b = found(examples.match[1], "B");
    const path = `/v1/games/${b.gameId}/prices?region=us`;
    const { data } = recorded.get(path) as { data: { offers: { productId: string }[] } };
    const offer = found(
      data.offers.find((o) => o.productId === b.productId),
      "B's recorded offer",
    );
    const body = { data: { id: gameId ?? b.gameId, offers: offers(offer) } };
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      String(input).endsWith(path) ? Response.json(body) : gameDataApi(input),
    );
    return (await gamePage(offerPath("drift-vale", b))).shown;
  }

  it.each([
    ["no fields, as before", {}],
    ["null fields", { edition: null, platform: null }],
    ["values outside A1", { edition: "ultimate", platform: "switch" }],
    ["values that are not strings", { edition: 1, platform: ["pc"] }],
  ])("names no identity for %s, and keeps the price", async (_, fields) => {
    expect(await caseB((offer) => [{ ...offer, ...fields }])).toContain(
      "Edition Not specified Platform Not specified Store Xbox · US Price USD 24.00",
    );
  });

  it.each([
    ["edition", { edition: "deluxe" }, "Edition Deluxe Platform Not specified"],
    ["platform", { platform: "console" }, "Edition Not specified Platform Console"],
  ])("names the %s alone", async (_, fields, expected) => {
    expect(await caseB((offer) => [{ ...offer, ...fields }])).toContain(expected);
  });

  it("reads identity only from the offer in the asked region", async () => {
    const shown = await caseB((offer) => [
      { ...offer, region: "de", edition: "standard", platform: "console" },
      { ...offer, edition: "deluxe", platform: "pc" },
    ]);
    expect(shown).toContain("Edition Deluxe Platform PC Store Xbox · US");
  });

  it("reads nothing from another game's answer", async () => {
    const shown = await caseB(
      (offer) => [{ ...offer, edition: "deluxe", platform: "pc" }],
      found(examples.games[1], "namesake").id,
    );
    expect(shown).toContain("Selected offer Price unavailable");
    expect(shown).not.toMatch(/Deluxe|PC|USD/);
  });

  it("keeps each namesake's offers on its own page", async () => {
    const e = found(
      examples.match.find((s) => s.case === "E"),
      "E",
    );
    const a = found(
      examples.match.find((s) => s.case === "A"),
      "A",
    );
    for (const [slug, offer] of [
      ["drift-vale", e],
      ["drift-vale-2", a],
    ] as const) {
      const { shown } = await gamePage(offerPath(slug, offer));
      expect(shown).toContain("Edition Not specified Platform Not specified");
      expect(shown).toContain("This store offer is not listed for Drift Vale.");
      expect(shown).not.toMatch(/USD|Free now/);
    }
  });

  it.each(examples.alert.updates)(
    "Steam alert quote at $observedAt: PC, no edition",
    async (update) => {
      alertUpdate = update;
      const view = `alert-${update.quote.finalMinor}`;
      const { heading, shown } = await gamePage(offerPath(kestrel.slug, examples.alert), view);
      expect(heading).toBe("Kestrel Run");
      expect(shown).toContain(
        `Edition Not specified Platform PC Store Steam · US Price ${usd(update.expected.finalMinor)}`,
      );
    },
  );

  it("calls a listed Steam offer PC when the API names no platform", async () => {
    named = false;
    const { shown } = await gamePage(offerPath(kestrel.slug, examples.alert));
    expect(shown).toContain("Edition Not specified Platform PC Store Steam · US Price USD 20.00");
  });

  it("shows no price for the app the API does not track", async () => {
    const { shown } = await gamePage(offerPath(kestrel.slug, examples.missingAppId), "untracked");
    expect(shown).toContain("Edition Not specified Platform Not specified Store Steam · US");
    expect(shown).toContain("This store offer is not listed for Kestrel Run.");
    expect(shown).not.toContain("USD");
  });

  it("adds nothing to a page whose link names no offer", async () => {
    const { shown } = await gamePage("/games/drift-vale");
    expect(shown).toBe("");
    expect(requested).not.toContain(`/v1/games/${examples.match[0]!.gameId}/prices?region=us`);
  });

  it("says the price is unavailable when Game Data API is off", async () => {
    env.GDA_ENABLED = "false";
    const { shown } = await gamePage(offerPath(kestrel.slug, examples.alert));
    expect(shown).toContain("Selected offer Price unavailable");
    expect(requested).toEqual([]);
  });
});

describe("/deals carries a Steam offer to the game page", () => {
  /** The game link in each deal card's heading, in page order. */
  const cardLinks = (html: string) =>
    elements(parse(html))
      .filter((element) => element.tagName === "h2")
      .flatMap((heading) => elements(heading).filter((element) => element.tagName === "a"))
      .map((link) => found(attr(link, "href"), "card href"));

  it("links the alert example, and the page shows the price the card showed", async () => {
    const html = await visit(loadDeals, renderDeals, "/deals");
    save("deals", html);
    const link = found(cardLinks(html)[0], "Kestrel Run link");
    expect(link).toBe("/games/kestrel-run?offer=steam%3A9900001&region=us");
    expect(text(html)).toContain("USD 20.00");
    const { shown } = await gamePage(link, "via-deals");
    expect(shown).toContain("Edition Not specified Platform PC Store Steam · US Price USD 20.00");
  });

  it("links each namesake to its own offer, and leaves other stores' links plain", async () => {
    const links = cardLinks(await visit(loadDeals, renderDeals, "/deals"));
    expect(links.slice(1)).toEqual([
      "/games/drift-vale?offer=steam%3A9900011&region=us",
      "/games/drift-vale-2?offer=steam%3A9900012&region=us",
      "/games/kestrel-run",
    ]);
  });

  describe("how long the edge may keep a page a quote changes without showing it", () => {
    const inSeconds = (seconds: number) => new Date(NOON.getTime() + seconds * 1000).toISOString();
    const QUOTE_LIFE = 72 * 3600;
    const row = (over: object = {}) => ({
      ...dealRows[0]!,
      observed_at: inSeconds(-96 * 3600),
      valid_until: inSeconds(86_400),
      ...over,
    });
    const quoted = (checked: number, initialMinor: number, finalMinor: number) => {
      const quote = { ...alertUpdate.quote, initialMinor, finalMinor };
      alertUpdate = { ...alertUpdate, observedAt: inSeconds(checked), quote };
    };
    /** The lifetime granted to the edge fill for /deals, and the offers on it. */
    const fill = async () => {
      const url = new URL("/deals", WEB);
      let granted: string | undefined;
      const { deals } = await loadDeals({
        request: new Request(url, { headers: { "x-two-deals-edge-fill": "1" } }),
        url,
        isDataRequest: false,
        locals: {},
        setHeaders: (headers: Record<string, string>) => {
          granted = headers["x-two-deals-edge-document"] ?? granted;
        },
      });
      return [granted, (deals as { price: string }[]).map(({ price }) => text(price))];
    };

    it("ends when an ended-sale quote expires, because the store offer comes back", async () => {
      listedDeals = [row()];
      quoted(3600 - QUOTE_LIFE, 2400, 2400);
      expect(await fill()).toEqual(["60", []]);
      quoted(6.5 - QUOTE_LIFE, 2400, 2400);
      expect(await fill()).toEqual(["5", []]);
      quoted(0 - QUOTE_LIFE, 2400, 2400);
      expect(await fill()).toEqual(["60", ["USD 24.00"]]);
    });

    it("ends when an unpriced offer expires, because the next offer takes its place", async () => {
      unpriced = "no_price";
      listedDeals = [row({ valid_until: inSeconds(6.5) })];
      expect(await fill()).toEqual(["5", []]);
    });

    it("ends when a quote dated ahead of our clock starts to count", async () => {
      listedDeals = [row()];
      quoted(6.5, 2400, 2400);
      expect(await fill()).toEqual(["5", ["USD 24.00"]]);
      quoted(6.5 - QUOTE_LIFE, 4800, 3000);
      expect(await fill()).toEqual(["5", ["USD 30.00"]]);
    });
  });

  it("loads the filter script only on price filter URLs, never on a landing page", async () => {
    const freshFor = async (path: string) =>
      (await visit(loadDeals, renderDeals, path)).match(
        /<script src="\/islands\/deals-filter\.js" data-fresh="(\d+)" defer>/,
      )?.[1];
    for (const path of ["/deals", "/deals?store=steam", "/deals?store=humble"])
      expect(await freshFor(path), path).toBeUndefined();
    for (const path of ["/deals?price=free", "/deals?store=humble&price=", "/deals?price_max=25"])
      expect(await freshFor(path), path).toBe("60");
    // The only offer expires in 6.5 seconds, so the view may be reused for 5.
    listedDeals = [{ ...dealRows[3]!, valid_until: new Date(NOON.getTime() + 6500).toISOString() }];
    expect(await freshFor("/deals?price=")).toBe("5");
  });

  it("renders the parts of a filter page that the filter script looks for", async () => {
    listedDeals = [dealRows[3]!];
    const html = await visit(loadDeals, renderDeals, "/deals?price=");
    const main = /<main [^>]*id="main"[^>]*>(.*)<\/main>/s.exec(html)![1]!;
    expect(main).toMatch(/<h1\b/);
    expect(main).toMatch(/<nav\b[^>]*>.*<a href="\/deals\?.*<\/nav>/s);
    expect(main).toMatch(/<search\b[^>]*>.*<a href="\/deals\?.*<\/search>/s);
    expect(main).toMatch(/<ul class="deals-grid\b[^>]*>.*<li\b/s);
  });

  it("reuses a filtered view no longer than the discount borrowed from an older quote", async () => {
    const quoteChecked = (ms: number) => {
      const observedAt = new Date(NOON.getTime() - 72 * 3_600_000 + ms).toISOString();
      const quote = { ...alertUpdate.quote, initialMinor: 4800, finalMinor: 2400 };
      alertUpdate = { ...alertUpdate, observedAt, quote };
    };
    listedDeals = [dealRows[0]!];
    const view = async () => {
      const html = await visit(loadDeals, renderDeals, "/deals?price=");
      expect(text(html)).toContain("USD 24.00");
      return [/data-fresh="(\d+)"/.exec(html)?.[1], text(html).includes("USD 48.00")];
    };
    quoteChecked(3_600_000);
    expect(await view()).toEqual(["60", true]);
    quoteChecked(6500);
    expect(await view()).toEqual(["5", true]);
    quoteChecked(0);
    expect(await view()).toEqual(["60", false]);
  });

  it.each([
    ["every offer", "/deals?price=", { price_minor: 2400 }, 2400, 2400],
    ["recorded lows", "/deals?price=low", { price_minor: 2400 }, 4800, 3000],
    ["free offers", "/deals?price=free", { price_minor: 0 }, 4800, 3000],
  ])("reuses a view of %s no longer than the quote that hides one", async (...row) => {
    const [, path, over, initialMinor, finalMinor] = row;
    const at = (ms: number) => new Date(NOON.getTime() + ms).toISOString();
    const low = { historical_low_cents: over.price_minor, is_historical_low: true };
    const dates = { observed_at: at(-96 * 3_600_000), valid_until: at(86_400_000) };
    listedDeals = [{ ...dealRows[0]!, ...low, ...dates, ...over }];
    const view = async (quoteLeft: number) => {
      const quote = { ...alertUpdate.quote, initialMinor, finalMinor };
      alertUpdate = { ...alertUpdate, observedAt: at(quoteLeft - 72 * 3_600_000), quote };
      const html = await visit(loadDeals, renderDeals, path);
      return [/data-fresh="(\d+)"/.exec(html)?.[1], text(html).includes(kestrel.name)];
    };
    expect(await view(3_600_000)).toEqual(["60", false]);
    expect(await view(6500)).toEqual(["5", false]);
    expect(await view(0)).toEqual(["60", true]);
  });

  describe("when the stored Kestrel Run deal outlives its quote", () => {
    const offerLink = "/games/kestrel-run?offer=steam%3A9900001&region=us";

    beforeEach(() => {
      vi.setSystemTime(new Date("2026-12-04T12:00:00.001Z"));
      listedDeals = [{ ...dealRows[0]!, valid_until: "2027-01-01T08:00:00.000Z" }];
    });

    it.each(["stale", "no_price", "unavailable"] as const)(
      "drops the card when the API says %s",
      async (status) => {
        unpriced = status;
        const html = await visit(loadDeals, renderDeals, "/deals");
        save(`deals-${status}`, html);
        expect(cardLinks(html)).toEqual([]);
        expect(text(html)).not.toContain("USD 24.00");
        const { shown } = await gamePage(offerLink);
        expect(shown).not.toContain("USD");
      },
    );

    it.each([
      ["fails", () => new Response(null, { status: 503 })],
      [
        "does not track the app",
        () =>
          Response.json({
            store: "steam",
            region: "us",
            items: [{ store: "steam", productId: examples.alert.productId, prices: null }],
          }),
      ],
    ])("keeps the stored card when the price read %s", async (_, answer) => {
      vi.stubGlobal("fetch", async () => answer());
      const html = await visit(loadDeals, renderDeals, "/deals");
      expect(cardLinks(html)).toEqual([offerLink]);
      expect(text(html)).toContain("USD 24.00");
    });
  });
});

describe("lists a store price beside the selected offer only for that offer", () => {
  const appId = examples.alert.productId;
  const otherApp = "9900099";
  const listed = (product: string, minor: number, currency = "USD") => ({
    ...dealRow(kestrel.slug, kestrel.name, "steam", product),
    price_minor: minor,
    currency,
  });
  const kestrelPath = offerPath(kestrel.slug, examples.alert);
  const app = (id: string) => `href="https://store.steampowered.com/app/${id}/"`;

  /** Every store price the page shows outside the selected offer section. */
  async function beside(path: string) {
    const { html, shown } = await gamePage(path);
    const main = /<main[\s\S]*<\/main>/.exec(html)![0];
    const rest = main.replace(/<section class="selected-offer[\s\S]*?<\/section>/, "");
    return { html: rest, shown, prices: text(rest).match(/[A-Z]{3} [\d.]+/g) };
  }

  /** The API's per-game read answers this way; its other reads stay as they are. */
  const perGameRead = (answer: () => Response) =>
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      String(input).includes(`/v1/games/${kestrel.id}/prices`) ? answer() : gameDataApi(input),
    );

  it("1: keeps the same offer's stored price when the API is off", async () => {
    env.GDA_ENABLED = "false";
    catalogOffers = [listed(appId, 2400)];
    const { html, shown, prices } = await beside(kestrelPath);
    expect(shown).toContain("Selected offer Price unavailable");
    expect(prices).toEqual(["USD 24.00"]);
    expect(html).toContain(app(appId));
  });

  it("2: keeps the same offer's price when the per-game read fails", async () => {
    perGameRead(() => new Response(null, { status: 503 }));
    catalogOffers = [listed(appId, 2400)];
    const { shown, prices } = await beside(kestrelPath);
    expect(shown).toContain("Selected offer Price unavailable");
    expect(prices).toEqual(["USD 20.00"]);
  });

  // Unresolved: the two reads disagree. Today the page shows both answers.
  it("3: keeps the same offer's batch price when the per-game read has none", async () => {
    const { store, productId } = examples.alert;
    const offers = [{ store, productId, region: "us", status: "no_price", price: null }];
    perGameRead(() => Response.json({ data: { id: kestrel.id, offers } }));
    catalogOffers = [listed(appId, 2400)];
    const { shown, prices } = await beside(kestrelPath);
    expect(shown).toContain("Store Steam · US");
    expect(shown).not.toContain("USD");
    expect(prices).toEqual(["USD 20.00"]);
  });

  it("4: leaves out another app's price", async () => {
    env.GDA_ENABLED = "false";
    catalogOffers = [listed(otherApp, 3900)];
    const { html, prices } = await beside(kestrelPath);
    expect(prices).toBeNull();
    expect(html).not.toContain(app(otherApp));
    expect(text(html)).not.toContain("verified offers for this game");
    expect(html).toContain('href="/deals"');
  });

  it("5: lists only the selected app when the game has two", async () => {
    env.GDA_ENABLED = "false";
    catalogOffers = [listed(otherApp, 3900), listed(appId, 2400)];
    const { html, prices } = await beside(kestrelPath);
    expect(prices).toEqual(["USD 24.00"]);
    expect(html).not.toContain(app(otherApp));
  });

  it("6: leaves a Steam price off an Xbox offer", async () => {
    catalogOffers = [listed(otherApp, 1100)];
    const c = found(
      examples.match.find((s) => s.case === "C"),
      "C",
    );
    const { html, prices } = await beside(offerPath(gameById(c.gameId).slug, c));
    expect(prices).toBeNull();
    expect(html).not.toContain(app(otherApp));
  });

  it("leaves out the same app's price in another region", async () => {
    env.GDA_ENABLED = "false";
    catalogOffers = [listed(appId, 2200, "EUR")];
    expect((await beside(kestrelPath)).prices).toBeNull();
  });

  it.each([
    [examples.alert.productId, ["USD 20.00"]],
    ["9900099", []],
  ])("shows the Steam price block of app %s only for that app", async (blockApp, expected) => {
    env.GAME_PRICES_ENABLED = "true";
    steamAppId = Number(blockApp);
    const { prices } = await beside(kestrelPath);
    expect([...new Set(prices ?? [])]).toEqual(expected);
  });

  it("lists every offer on a link that names none", async () => {
    env.GDA_ENABLED = "false";
    catalogOffers = [listed(otherApp, 3900), listed(appId, 2400)];
    const { prices } = await beside(`/games/${kestrel.slug}`);
    expect(prices).toEqual(["USD 39.00", "USD 24.00"]);
  });

  it("never labels the price row twice", async () => {
    const c = found(
      examples.match.find((s) => s.case === "C"),
      "C",
    );
    const { shown } = await beside(offerPath(gameById(c.gameId).slug, c));
    expect(shown).toContain("Price Unavailable");
    expect(shown).not.toContain("Price Price");
  });
});

describe("/games/[slug] hands an eligible visitor to B1's group", () => {
  // B1's outsider /lfg-find link for lfg-b1-night.
  const destination =
    "https://discord.com/channels/900000000000000001/900000000000000002/900000000000000020";
  const caseA = offerPath("drift-vale", found(examples.match[0], "A"));
  const feeds: Record<string, unknown> = {
    open: { data: groups.states.open },
    full: { data: groups.states.full },
    private: { data: groups.states.private },
    none: { data: groups.states.none },
  };
  let asked: string[] = [];
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
  const withFeed = (feed: unknown) => {
    groupFeed = async (gameId) => {
      asked.push(gameId);
      return feed;
    };
  };
  /** The game page with this feed, and the text of its group section. */
  async function groupPage(path: string, feed: unknown, view?: string) {
    withFeed(feed);
    const { html } = await gamePage(path, view);
    const section = /<section class="group-opening[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    return { html, section, shown: text(section) };
  }

  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-01T12:05:00.000Z"));
    asked = [];
  });

  it("open: names the game and terms before sign-in and links B1's Discord post", async () => {
    const { section, shown } = await groupPage(caseA, feeds.open, "w2-open");
    expect(asked).toEqual([examples.games[0]!.id]);
    expect(shown).toContain("Players for Drift Vale Drift Vale PC night");
    expect(shown).toContain("a PC group for Drift Vale, starting Dec 4, 2026, 8:00 PM UTC");
    expect(shown).toContain("1 of 2 places open as of Dec 1, 2026, 12:01 PM UTC");
    expect(shown).toContain("The site holds no place.");
    expect(shown).toContain("Joining needs a Discord account and membership in the TWO server.");
    expect(hrefs(section)).toEqual([destination]);
  });

  it("full: offers no place and links no group", async () => {
    const { html, shown } = await groupPage(caseA, feeds.full, "w2-full");
    expect(shown).toContain("Drift Vale PC night (PC) is full");
    expect(shown).toContain("No place is open.");
    expect(html).not.toContain("discord.com/channels");
  });

  it("private: the page is the page of a game without a group", async () => {
    const hidden = await groupPage(caseA, feeds.private, "w2-private");
    const none = await groupPage(caseA, feeds.none, "w2-none");
    expect(hidden.html).toBe(none.html);
    expect(hidden.html).not.toMatch(/quiet run|lfg-w2-quiet|900000000000000030/);
  });

  it("no group: promises no opening and offers no next step of its own", async () => {
    const { html, section, shown } = await groupPage(caseA, feeds.none);
    expect(shown).toBe("Players for Drift Vale No open group is listed for Drift Vale.");
    expect(hrefs(section)).toEqual([]);
    expect(html).not.toContain("discord.com/channels");
  });

  it.each([
    ["the namesake (E), also on PC", offerPath("drift-vale-2", found(examples.match[4], "E"))],
    ["the namesake's offer on Drift Vale's page", offerPath("drift-vale", examples.match[4]!)],
    ["Drift Vale on console (C)", offerPath("drift-vale", found(examples.match[2], "C"))],
  ])("rejects B1's PC group for %s", async (_, path) => {
    const { html, shown } = await groupPage(path, feeds.open);
    expect(shown).toMatch(/^Players for Drift Vale No open group is listed for Drift Vale\.$/);
    expect(html).not.toContain("discord.com/channels");
  });

  it("lists no group from counts or a failing feed", async () => {
    const counts = { data: [], memberCount: 900, onlineCount: 42, presenceCount: 42 };
    expect((await groupPage(caseA, counts)).shown).toContain("No open group is listed");
    groupFeed = async () => {
      throw new Error("feed down");
    };
    expect(text((await gamePage(caseA)).html)).toContain("No open group is listed");
  });

  it("adds no group section to a page whose link names no offer", async () => {
    const { section } = await groupPage("/games/drift-vale", feeds.open);
    expect(section).toBe("");
    expect(asked).toEqual([]);
  });
});

describe("/games/[slug] on Friday, after Tuesday's Drift Vale group closed", () => {
  // Alex saved Tuesday's PC page; every Friday visit reopens that same link.
  const tuesdayLink = offerPath("drift-vale", found(examples.match[0], "A"));
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
  const jo = found(friday.cases["jo-open"].visits[0]?.groups[0], "Jo's group");
  type Case = keyof typeof friday.cases;

  /** One visit at `at`: Tuesday's closed group, the private and namesake decoys, then `groups`. */
  async function fridayPage(at: string, groups: unknown[], view?: string) {
    vi.setSystemTime(new Date(at));
    groupFeed = async () => ({ data: [friday.tuesday, ...friday.decoys, ...groups] });
    const { html } = await gamePage(tuesdayLink, view);
    const section = /<section class="group-opening[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    return { html, section, shown: text(section) };
  }
  const caseVisit = (name: Case, index = 0) => {
    const step = found(friday.cases[name].visits[index], `${name} visit ${index}`);
    return fridayPage(step.at, step.groups, `w3-${name}-${index}`);
  };
  /** Nothing on a Friday page may name a player, Tuesday's group, a private group or the namesake. */
  const discloses = (html: string) =>
    /Alex|\bJo\b|\bSam\b|Tuesday run|lfg-w3|invite-only|namesake|9000000000000000(40|41|42)/.exec(
      html,
    )?.[0];
  const none = "Players for Drift Vale No open group is listed for Drift Vale.";

  it.each([
    ["jo-open", "Drift Vale Friday run", "3 of 4", "900000000000000050"],
    ["sam-open", "Drift Vale late crew", "2 of 3", "900000000000000060"],
  ] as const)(
    "%s: the next group for the same game, whoever plays",
    async (name, title, open, post) => {
      const { html, section, shown } = await caseVisit(name);
      expect(shown).toContain(`Players for Drift Vale ${title}`);
      expect(shown).toContain("a PC group for Drift Vale");
      expect(shown).toContain(`${open} places open`);
      expect(hrefs(section)).toEqual([
        `https://discord.com/channels/900000000000000001/900000000000000002/${post}`,
      ]);
      expect(discloses(html)).toBeUndefined();
    },
  );

  it("the group fills after Alex opens the page: the next visit offers no place", async () => {
    const first = await caseVisit("fills", 0);
    expect(first.shown).toContain("1 of 2 places open");
    expect(first.shown).toContain("The site holds no place.");
    const next = await caseVisit("fills", 1);
    expect(next.shown).toContain("Drift Vale Friday run (PC) is full");
    expect(next.html).not.toContain("discord.com/channels");
    expect(discloses(first.html + next.html)).toBeUndefined();
  });

  it.each(["tuesday-link", "cancelled"] as const)(
    "%s: no next group, no place, no next step",
    async (name) => {
      const { html, shown } = await caseVisit(name);
      expect(shown).toBe(none);
      expect(html).not.toContain("discord.com/channels");
      expect(discloses(html)).toBeUndefined();
    },
  );

  it("the private group alone renders the page of a game without a group", async () => {
    const at = "2026-12-11T18:00:00.000Z";
    vi.setSystemTime(new Date(at));
    groupFeed = async () => ({ data: friday.decoys });
    const hidden = (await gamePage(tuesdayLink)).html;
    groupFeed = NO_GROUPS;
    expect(hidden).toBe((await gamePage(tuesdayLink)).html);
  });

  it.each([
    [
      "Tuesday's post left open after its start",
      { ...friday.tuesday, status: "open", taken: 1, checkedAt: "2026-12-11T17:59:00.000Z" },
    ],
    [
      "a listing checked 15 minutes and 1 second ago",
      { ...jo, checkedAt: "2026-12-11T17:44:59.000Z" },
    ],
    ["a listing checked after the visit", { ...jo, checkedAt: "2026-12-11T18:00:01.000Z" }],
  ])("a stale link or listing promises nothing: %s", async (_, stale) => {
    const { html, shown } = await fridayPage("2026-12-11T18:00:00.000Z", [stale]);
    expect(shown).toBe(none);
    expect(html).not.toContain("discord.com/channels");
  });

  it("skips a stale listing for the next fresh one", async () => {
    const stale = { ...jo, checkedAt: "2026-12-11T17:40:00.000Z" };
    const later = { ...jo, title: "Drift Vale later run", startsAt: "2026-12-11T22:00:00.000Z" };
    const { shown } = await fridayPage("2026-12-11T18:00:00.000Z", [stale, later]);
    expect(shown).toContain("Players for Drift Vale Drift Vale later run");
  });
});
