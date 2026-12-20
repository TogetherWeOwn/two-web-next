import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { llmsTxt } from "../src/ai-friendly/md";
import type { Db } from "../src/db";
import type { Env } from "../src/env";
import { type AffiliateConfig, affiliateProductUrl } from "../src/games/affiliate";
import { loadCatalogDeals, publishedGameTitle } from "../src/games/catalog";
import { dealsHubLinked, gamesIndexLinked } from "../src/games/routes";
import { resolveSponsoredOffer } from "../src/games/sponsored-deal";
import app from "../src/index";
import { dispatchHookRequest, type HookDispatchDeps } from "../src/route-ownership";
import { securityHeadersFor } from "../src/http/secure-headers";
import { buildSitemapUrls } from "../src/seo";
import { fetchKitStaticText, kitStaticTextFamily } from "../src/static-public";
import * as catalogFixtures from "./fixtures/catalog";
import { env } from "./helpers/member-data";

const appUrl = "https://togetherweown.com";
describe("catalog route and affiliate boundaries", () => {
  const resolve = vi.fn();
  const honoFetch = vi.fn();
  const sessionFor = vi.fn();
  async function request(path: string, catalog?: HookDispatchDeps["catalog"], method = "GET") {
    const url = new URL(path, appUrl);
    return dispatchHookRequest(
      { url, request: new Request(url, { method }), route: null, locals: {} },
      { appUrl, resolve, honoFetch, sessionFor, catalog },
    );
  }

  it("returns uncacheable noindex 404s before either renderer or a session read", async () => {
    const responses = await Promise.all(
      catalogFixtures.catalogRefusals.map(([path, flags, method]) => request(path, flags, method)),
    );
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const [i, [, , method]] of catalogFixtures.catalogRefusals.entries()) {
      if (method === "HEAD") expect(await responses[i]?.text()).toBe("");
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(honoFetch).not.toHaveBeenCalled();
    expect(sessionFor).not.toHaveBeenCalled();
    const legacy = await app.fetch(new Request(`${appUrl}/games/known`), {
      ...env,
      APP_URL: appUrl,
    });
    expect(legacy.status).toBe(404);
    expect(legacy.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("dispatches only enabled canonical documents and tags resolved 404s", async () => {
    resolve.mockImplementation(() => new Response(null, { status: 404 }));
    for (const [path, catalog] of catalogFixtures.enabledCatalogDocuments) {
      const response = await request(path, catalog);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
    expect(resolve).toHaveBeenCalledTimes(catalogFixtures.enabledCatalogDocuments.length);
    expect(sessionFor).not.toHaveBeenCalled();
  });

  it("admits HEAD for game and deal documents and allows IGDB covers on catalog pages", async () => {
    resolve.mockClear().mockImplementation(() => new Response(null));
    const flags = { games: "true", deals: "true", index: "true" };
    for (const path of ["/games/known-game", "/games/known-game.md", "/deals", "/deals.md"]) {
      expect((await request(path, flags, "HEAD")).status).toBe(200);
    }
    expect(resolve).toHaveBeenCalledTimes(4);
    const csp = (path: string) =>
      new Map(securityHeadersFor({ path, method: "GET" })).get("Content-Security-Policy");
    for (const path of ["/games", "/games/known-game", "/deals"]) {
      expect(csp(path)).toMatch(/img-src [^;]*https:\/\/images\.igdb\.com/);
    }
    expect(csp("/games/")).not.toContain("images.igdb.com");
  });

  it("admits GET /games/search.json only when the index is enabled and tags it noindex", async () => {
    resolve.mockClear().mockImplementation(
      () =>
        new Response(JSON.stringify({ query: "drift", games: [], hasMore: false }), {
          status: 200,
          headers: { "Cache-Control": "public, max-age=30, stale-while-revalidate=60" },
        }),
    );
    const flags = { games: "true", index: "true" };
    const ok = await request("/games/search.json?q=drift", flags);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(ok.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=60");
    for (const [invalidPath, catalog, method] of [
      ["/games/search.json?q=drift", undefined, "GET"],
      ["/games/search.json?q=drift", { games: "true" }, "GET"],
      ["/games/search.json?q=drift", flags, "POST"],
      ["/games/search.json?q=drift", flags, "HEAD"],
      ["/games/search.json/", flags, "GET"],
      ["/games/search.json/__data.json", flags, "GET"],
    ] as const) {
      const refused = await request(invalidPath, catalog, method);
      expect(refused.status).toBe(404);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(refused.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(sessionFor).not.toHaveBeenCalled();
  });

  it("admits only canonical share images while the game catalog is enabled", async () => {
    resolve.mockClear().mockImplementation(() => new Response(null));
    const flags = { games: "true" };
    const path = "/games/known-game/share.png";
    expect((await request(path, flags)).status).toBe(200);
    expect((await request(path, flags, "HEAD")).status).toBe(200);
    for (const [invalidPath, catalog, method] of [
      [path, undefined, "GET"],
      [path, flags, "POST"],
      [`${path}/`, flags, "GET"],
      ["/games/known%2Dgame/share.png", flags, "GET"],
      ["/games/known-game/share.svg", flags, "GET"],
    ] as const) {
      const response = await request(invalidPath, catalog, method);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("reads just the name from an allowlisted, hydrated row by its exact slug", async () => {
    const execute = vi
      .fn<(query: Parameters<PgDialect["sqlToQuery"]>[0]) => Promise<unknown[]>>()
      .mockResolvedValueOnce([{ name: "Published Game" }])
      .mockResolvedValueOnce([]);
    const db = { execute } as unknown as Db;
    await expect(publishedGameTitle(db, "published-game")).resolves.toBe("Published Game");
    await expect(publishedGameTitle(db, "unpublished-game")).resolves.toBeNull();
    const dialect = new PgDialect();
    expect(execute.mock.calls.map(([query]) => dialect.sqlToQuery(query))).toEqual([
      {
        sql: "SELECT name FROM games WHERE slug = $1 AND allowlisted AND fetched_at IS NOT NULL",
        params: ["published-game"],
        typings: ["none"],
      },
      {
        sql: "SELECT name FROM games WHERE slug = $1 AND allowlisted AND fetched_at IS NOT NULL",
        params: ["unpublished-game"],
        typings: ["none"],
      },
    ]);
  });

  it("keeps the catalog out of the default document and sitemap", () => {
    const docs = [llmsTxt(appUrl), ...buildSitemapUrls(appUrl, []).map(({ loc }) => loc)].join();
    expect(docs).not.toMatch(/https:\/\/togetherweown\.com\/(games|deals)/);
  });

  it("keeps catalog discovery out of the legacy llms.txt even with both catalogs enabled", async () => {
    const response = await app.fetch(new Request(`${appUrl}/llms.txt`), {
      ...env,
      APP_URL: appUrl,
      IGDB_GAMES_ENABLED: "true",
      GAMES_INDEX_ENABLED: "true",
      DEALS_HUB_ENABLED: "true",
    });
    expect(await response.text()).toBe(llmsTxt(appUrl));
  });

  it.each([
    {
      games: undefined,
      index: undefined,
      deals: undefined,
      staticText: undefined,
      showGames: false,
    },
    { games: "true", index: "false", deals: "true", staticText: undefined, showGames: false },
    { games: "TRUE", index: "true", deals: "false", staticText: undefined, showGames: false },
    { games: "false", index: "true", deals: "false", staticText: "true", showGames: false },
    { games: "true", index: "true", deals: "false", staticText: undefined, showGames: true },
    { games: "true", index: "true", deals: "true", staticText: undefined, showGames: true },
  ])(
    "serves llms.txt with games=$games index=$index deals=$deals staticText=$staticText",
    async ({ games, index, deals, staticText, showGames }) => {
      const config: Env = {
        ...env,
        APP_URL: appUrl,
        IGDB_GAMES_ENABLED: games,
        GAMES_INDEX_ENABLED: index,
        DEALS_HUB_ENABLED: deals,
        KIT_ROUTE_STATIC_TEXT: staticText,
      };
      const url = new URL("/llms.txt", appUrl);
      const sessionFor = vi.fn();
      if (!staticText)
        expect(kitStaticTextFamily(config).routes).toMatchObject([
          { path: "/llms.txt", method: "GET" },
        ]);
      const send = (bindings: Env, method = "GET", etag?: string) => {
        const headers = new Headers({ cookie: "web_session=synthetic" });
        if (etag) headers.set("if-none-match", etag);
        const request = new Request(url, { method, headers });
        return dispatchHookRequest(
          { url, request, route: { id: "/llms.txt" }, locals: {} },
          {
            appUrl,
            apiFamilies: [kitStaticTextFamily(bindings)],
            honoFetch: async (request) => app.fetch(request, bindings),
            resolve: async ({ request }) =>
              (await fetchKitStaticText(request, bindings)) ?? new Response(null, { status: 405 }),
            sessionFor,
          },
        );
      };
      const showDeals = deals === "true";
      const get = await send(config);
      expect(get.status).toBe(200);
      expect(get.headers.get("x-two-renderer")).toBe(
        showGames || showDeals || staticText === "true" ? "kit" : null,
      );
      expect(get.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(get.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(get.headers.has("set-cookie")).toBe(false);
      const body = await get.text();
      expect(body.includes(`[Games](${appUrl}/games)`)).toBe(showGames);
      expect(body.includes("Game data by [IGDB.com](https://www.igdb.com/)")).toBe(showGames);
      expect(body.includes(`[Game deals](${appUrl}/deals)`)).toBe(showDeals);
      expect(body.includes(`[Markdown](${appUrl}/deals.md)`)).toBe(showDeals);

      const etag = get.headers.get("etag") ?? "";
      expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
      const changed = await send({
        ...config,
        IGDB_GAMES_ENABLED: "true",
        GAMES_INDEX_ENABLED: showGames ? "false" : "true",
      });
      const otherEtag = changed.headers.get("etag") ?? "";
      expect(otherEtag).toMatch(/^"[0-9a-f]{40}"$/);
      expect(otherEtag).not.toBe(etag);

      for (const method of ["GET", "HEAD"]) {
        const cached = await send(config, method, etag);
        expect(cached.status).toBe(304);
        expect(cached.headers.get("etag")).toBe(etag);
        expect(cached.headers.get("cache-control")).toBe(get.headers.get("cache-control"));
        expect(await cached.text()).toBe("");

        const stale = await send(config, method, otherEtag);
        expect(stale.status).toBe(200);
        expect(stale.headers.get("etag")).toBe(etag);
        expect(stale.headers.get("content-type")).toBe(get.headers.get("content-type"));
        expect(await stale.text()).toBe(method === "HEAD" ? "" : body);
      }
      const head = await send(config, "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(etag);
      expect(await head.text()).toBe("");
      expect(sessionFor).not.toHaveBeenCalled();
    },
  );

  it("rebuilds the approved product link with only configured affiliate and UTM parameters", () => {
    expect(
      affiliateProductUrl(
        "https://www.humblebundle.com/store/example-game?partner=old&redirect=https://elsewhere.example#offer",
        catalogFixtures.humbleAffiliateConfig,
      ),
    ).toBe("https://www.humblebundle.com/store/example-game?partner=two-store&utm_source=two");
  });

  it("serves IndieGala product links only with the approved ref method", () => {
    const url = "https://www.indiegala.com/store/game/example-game/123";
    const config: AffiliateConfig = {
      ...catalogFixtures.humbleAffiliateConfig,
      storeKey: "indiegala",
      network: "direct",
      productHosts: ["www.indiegala.com"],
      paramName: "ref",
    };
    expect(affiliateProductUrl(`${url}?ref=old`, config)).toBe(
      `${url}?ref=two-store&utm_source=two`,
    );
    expect(affiliateProductUrl(url, { ...config, linkMethod: "none" })).toBeNull();
    expect(affiliateProductUrl(url, { ...config, paramName: "partner" })).toBeNull();
    expect(affiliateProductUrl(url, { ...config, affiliateTag: null })).toBeNull();
    expect(affiliateProductUrl("https://www.indiegala.com/store/product/123", config)).toBeNull();
  });

  it("fails closed for merchant lookalikes, redirect paths, network mismatches and parked stores", () => {
    for (const [url, config] of catalogFixtures.affiliateRefusals) {
      expect(affiliateProductUrl(url, config)).toBeNull();
    }
    expect(
      affiliateProductUrl(
        "https://www.cheapshark.com/store/example-game",
        catalogFixtures.humbleAffiliateConfig,
      ),
    ).toBeNull();
  });

  it("uses the approved Impact product landing page and a direct Steam URL", () => {
    const config = catalogFixtures.humbleAffiliateConfig;
    const product = "https://humblebundle.com/store/example-game";
    const tracking = "https://humblebundle.sjv.io/c/10/20/30?prodsku=example";
    const result = affiliateProductUrl(product, config, tracking);
    const destination = new URL(result!);
    expect(destination.origin).toBe("https://humblebundle.sjv.io");
    expect(destination.searchParams.get("subId1")).toBe("two-store");
    expect(destination.searchParams.get("u")).toBe(`${product}?utm_source=two`);
    expect(affiliateProductUrl(product, config, `${tracking}&u=https://itad.link/deal`)).toBeNull();
    expect(
      affiliateProductUrl("https://store.steampowered.com/app/123?redirect=bad", {
        ...config,
        storeKey: "steam",
        network: "steam",
        linkMethod: "none",
        productHosts: ["store.steampowered.com"],
      }),
    ).toBe("https://store.steampowered.com/app/123?utm_source=two");
  });

  it("serves mapped Steam offers and excludes other stores and unexpected cover hosts", async () => {
    const offer = catalogFixtures.catalogPayloads[1].row;
    const steam = {
      ...offer,
      storeKey: "steam",
      network: "steam",
      linkMethod: "none",
      productHosts: ["store.steampowered.com"],
      name: "Steam",
      cover_url: "https://example.org/cover.jpg",
      product_url: "https://store.steampowered.com/app/400/?partner=old",
    };
    const execute = vi
      .fn()
      .mockResolvedValue([
        steam,
        { ...steam, product_url: "https://www.cheapshark.com/redirect?dealID=anything" },
        { ...offer, product_url: "https://itad.link/free" },
      ]);
    const rows = await loadCatalogDeals({ execute } as unknown as Db, steam.slug);
    expect(rows).toEqual([
      expect.objectContaining({
        href: "https://store.steampowered.com/app/400/?utm_source=two",
        sponsored: false,
        coverUrl: null,
        historicalLow: "USD\u00a09.99",
      }),
    ]);
  });

  it("rejects price ceilings on store and game reads before querying offers", async () => {
    const execute = vi.fn();
    const db = { execute } as unknown as Db;
    await expect(loadCatalogDeals(db, undefined, "steam", false, 0)).rejects.toThrow(TypeError);
    await expect(loadCatalogDeals(db, "portal-2", undefined, false, 29)).rejects.toThrow(TypeError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("discloses and routes any configured affiliate method as sponsored", async () => {
    const offer = catalogFixtures.catalogPayloads[1].row;
    const hosts = ["store.steampowered.com"];
    const steam = { ...offer, storeKey: "steam", network: "steam", paramName: "ref" };
    const row = { ...steam, productHosts: hosts, product_url: `https://${hosts[0]}/app/400/` };
    const execute = vi.fn().mockResolvedValue([row]);
    const [deal] = await loadCatalogDeals({ execute } as unknown as Db, steam.slug);
    expect(deal).toMatchObject({
      href: "https://store.steampowered.com/app/400/?ref=two-store&utm_source=two",
      sponsored: true,
    });
  });

  it("counts user-activated sponsored redirects without logging merchant or request data", async () => {
    const offer = catalogFixtures.catalogPayloads[1].row;
    const execute = vi.fn().mockResolvedValue([offer]);
    const telemetry = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const activeEnv = {
        ...env,
        DEALS_HUB_ENABLED: "true",
        ADMIN_DB: { execute } as unknown as Db,
      };
      const headers = {
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-User": "?1",
        Cookie: "session=private",
      };
      const url = `${appUrl}/deals?out=${offer.id}&source=hub&url=https://example.com/`;
      const location = { location: catalogFixtures.catalogPayloads[1].expected.deals[0].href };
      expect(await resolveSponsoredOffer(new Request(url, { headers }), activeEnv)).toEqual(
        location,
      );
      expect(
        await resolveSponsoredOffer(new Request(url, { method: "HEAD", headers }), activeEnv),
      ).toEqual(location);
      expect(await resolveSponsoredOffer(new Request(url), activeEnv)).toEqual(location);
      expect(telemetry).toHaveBeenCalledExactlyOnceWith({
        event: "catalog_affiliate_click",
        slug: offer.slug,
        store: "humble-bundle",
        source: "hub",
      });

      execute.mockResolvedValueOnce([]);
      expect(await resolveSponsoredOffer(new Request(url, { headers }), activeEnv)).toEqual({
        location: null,
      });
      expect(telemetry).toHaveBeenCalledTimes(1);

      for (const source of ["store", "game"]) {
        const from = url.replace("source=hub", `source=${source}`);
        await resolveSponsoredOffer(new Request(from, { headers }), activeEnv);
        expect(telemetry).toHaveBeenLastCalledWith(expect.objectContaining({ source }));
      }
      expect(telemetry).toHaveBeenCalledTimes(3);

      execute.mockClear();
      const repeated = new Request(`${url}&source=store`, { headers });
      expect(await resolveSponsoredOffer(repeated, activeEnv)).toBeNull();
      expect(execute).not.toHaveBeenCalled();
      expect(telemetry).toHaveBeenCalledTimes(3);
    } finally {
      telemetry.mockRestore();
    }
  });
});

describe("deals hub chrome link", () => {
  it("links /deals only for the exact enabled flag", () => {
    expect(dealsHubLinked("true")).toBe(true);
    for (const flag of [undefined, "", "false", "TRUE", "1"])
      expect(dealsHubLinked(flag)).toBe(false);
  });

  it("never links /deals or /games from the 1033 compat packet, which 404s the catalog", () => {
    const global = globalThis as { __TWO_WEB_1033_COMPAT__?: boolean };
    global.__TWO_WEB_1033_COMPAT__ = true;
    try {
      expect(dealsHubLinked("true")).toBe(false);
      expect(gamesIndexLinked("true", "true")).toBe(false);
    } finally {
      delete global.__TWO_WEB_1033_COMPAT__;
    }
  });
});
