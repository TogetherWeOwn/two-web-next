import { describe, expect, it, vi } from "vitest";
import { llmsTxt } from "../src/ai-friendly/md";
import type { Db } from "../src/db";
import { affiliateProductUrl } from "../src/games/affiliate";
import { loadCatalogDeals } from "../src/games/catalog";
import { dealsHubLinked } from "../src/games/routes";
import { sponsoredDealLocation } from "../src/games/sponsored-deal";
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
    for (const path of ["/games/known-game", "/deals", "/deals.md"]) {
      expect((await request(path, flags, "HEAD")).status).toBe(200);
    }
    expect(resolve).toHaveBeenCalledTimes(3);
    const csp = (path: string) =>
      new Map(securityHeadersFor({ path, method: "GET" })).get("Content-Security-Policy");
    for (const path of ["/games", "/games/known-game", "/deals"]) {
      expect(csp(path)).toMatch(/img-src [^;]*https:\/\/images\.igdb\.com/);
    }
    expect(csp("/games/")).not.toContain("images.igdb.com");
  });

  it("keeps the catalog off discovery documents", () => {
    const docs = [llmsTxt(appUrl), ...buildSitemapUrls(appUrl, []).map(({ loc }) => loc)].join();
    expect(docs).not.toMatch(/https:\/\/togetherweown\.com\/(games|deals)/);
  });

  it("advertises only the live Deals alternate, with either static-text flag", async () => {
    const url = new URL("/llms.txt", appUrl);
    for (const deals of [undefined, "TRUE", "true"]) {
      for (const staticText of [undefined, "true"]) {
        const bindings = {
          ...env,
          APP_URL: appUrl,
          DEALS_HUB_ENABLED: deals,
          KIT_ROUTE_STATIC_TEXT: staticText,
        };
        const request = new Request(url);
        const response = await dispatchHookRequest(
          { request, url, route: { id: url.pathname }, locals: {} },
          {
            appUrl,
            apiFamilies: [kitStaticTextFamily(bindings)],
            resolve: async () => (await fetchKitStaticText(request, bindings))!,
            honoFetch: (request) => Promise.resolve(app.fetch(request, bindings)),
          },
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body.includes(`${appUrl}/deals.md`)).toBe(deals === "true");
        expect(body).not.toContain(`${appUrl}/games`);
      }
    }
    const legacy = await app.fetch(new Request(url), {
      ...env,
      APP_URL: appUrl,
      DEALS_HUB_ENABLED: "true",
    });
    expect(await legacy.text()).not.toContain("/deals.md");
  });

  it("rebuilds the approved product link with only configured affiliate and UTM parameters", () => {
    expect(
      affiliateProductUrl(
        "https://www.humblebundle.com/store/example-game?partner=old&redirect=https://elsewhere.example#offer",
        catalogFixtures.humbleAffiliateConfig,
      ),
    ).toBe("https://www.humblebundle.com/store/example-game?partner=two-store&utm_source=two");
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
      const clicked = await sponsoredDealLocation(new Request(url, { headers }), activeEnv);
      expect(clicked).toBe(catalogFixtures.catalogPayloads[1].expected.deals[0].href);
      await sponsoredDealLocation(new Request(url, { method: "HEAD", headers }), activeEnv);
      await sponsoredDealLocation(new Request(url), activeEnv);
      expect(telemetry).toHaveBeenCalledExactlyOnceWith({
        event: "catalog_affiliate_click",
        slug: offer.slug,
        store: "humble-bundle",
        source: "hub",
      });

      execute.mockResolvedValueOnce([]);
      expect(await sponsoredDealLocation(new Request(url, { headers }), activeEnv)).toBeNull();
      expect(telemetry).toHaveBeenCalledTimes(1);

      const fromStore = url.replace("source=hub", "source=store");
      await sponsoredDealLocation(new Request(fromStore, { headers }), activeEnv);
      expect(telemetry).toHaveBeenLastCalledWith(expect.objectContaining({ source: "store" }));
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

  it("never links /deals from the 1033 compat packet, which 404s the catalog", () => {
    const global = globalThis as { __TWO_WEB_1033_COMPAT__?: boolean };
    global.__TWO_WEB_1033_COMPAT__ = true;
    try {
      expect(dealsHubLinked("true")).toBe(false);
    } finally {
      delete global.__TWO_WEB_1033_COMPAT__;
    }
  });
});
