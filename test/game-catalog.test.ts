import { describe, expect, it, vi } from "vitest";
import { llmsTxt } from "../src/ai-friendly/md";
import { affiliateProductUrl } from "../src/games/affiliate";
import app from "../src/index";
import { dispatchHookRequest, type HookDispatchDeps } from "../src/route-ownership";
import { buildSitemapUrls } from "../src/seo";
import { env } from "./helpers/member-data";

const appUrl = "https://togetherweown.com";

describe("catalog crawl boundaries", () => {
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
    const paths = [
      "/games/Bad-Case",
      "/games/two--words",
      "/games/known%2Fanything",
      "/%67ames/known",
      `/games/${"a".repeat(56)}`,
      "/deals/sale",
    ];
    const enabled = { games: "true", deals: "true" };
    const responses = await Promise.all([
      ...paths.map((path) => request(path, enabled)),
      request("/games/known"),
      request("/deals", { deals: "TRUE" }),
      request("/deals", enabled, "POST"),
      request("/deals.md"),
      request("/games/known.md", enabled, "HEAD"),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(await responses.at(-1)?.text()).toBe("");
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
    for (const [path, catalog] of [
      ["/games/known-game", { games: "true" }],
      ["/deals", { deals: "true" }],
    ] as const) {
      const response = await request(path, catalog);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(sessionFor).not.toHaveBeenCalled();
  });

  it("keeps the catalog off discovery documents", () => {
    const docs = [llmsTxt(appUrl), ...buildSitemapUrls(appUrl, []).map(({ loc }) => loc)].join(
      "\n",
    );
    expect(docs).not.toMatch(/https:\/\/togetherweown\.com\/(games|deals)/);
  });
});

describe("direct affiliate links", () => {
  const config = {
    storeKey: "humble-bundle",
    enabled: true,
    network: "humble" as const,
    affiliateTag: "two-store",
    utmTemplate: { utm_source: "two", next: "https://example.org" },
  };
  it("rebuilds the approved product link with only configured affiliate and UTM parameters", () => {
    expect(
      affiliateProductUrl(
        "https://www.humblebundle.com/store/example-game?partner=old&redirect=https://elsewhere.example#offer",
        config,
      ),
    ).toBe("https://www.humblebundle.com/store/example-game?partner=two-store&utm_source=two");
  });

  it("fails closed for merchant lookalikes, redirect paths, network mismatches and parked stores", () => {
    for (const source of [
      "https://coupon-links.example/redirect?to=https://www.humblebundle.com/store/example-game",
      "https://www.humblebundle.com.evil.example/store/example-game",
      "https://name@www.humblebundle.com/store/example-game",
      "https://www.humblebundle.com:8443/store/example-game",
      "http://www.humblebundle.com/store/example-game",
      "https://www.humblebundle.com/redirect",
      "https://www.humblebundle.com/store/%2fredirect",
    ])
      expect(affiliateProductUrl(source, config)).toBeNull();
    const product = "https://humblebundle.com/store/example-game";
    expect(affiliateProductUrl(product, { ...config, network: "impact" })).toBeNull();
    expect(affiliateProductUrl(product, { ...config, enabled: false })).toBeNull();
    expect(affiliateProductUrl(product, { ...config, affiliateTag: null })).toBeNull();
    expect(
      affiliateProductUrl("https://2game.com/example-game", {
        ...config,
        storeKey: "2game",
        network: "2game",
        enabled: false,
      }),
    ).toBeNull();
  });
});
