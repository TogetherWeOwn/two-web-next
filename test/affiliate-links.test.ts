import { describe, expect, it } from "vitest";
import {
  type AffiliateConfig,
  affiliateProductUrl,
  networkDestination,
  networkLink,
} from "../src/games/affiliate";
import { humbleAffiliateConfig } from "./fixtures/catalog";

const epic: AffiliateConfig = {
  storeKey: "epic",
  network: "direct",
  enabled: true,
  affiliateTag: "two-1",
  utmTemplate: { utm_source: "two" },
  linkMethod: "none",
  paramName: null,
  linkTemplate: null,
  productHosts: ["store.epicgames.com"],
};
const game = "https://store.epicgames.com/en-US/p/hades";
const landing = `${game}?utm_source=two`;
const encoded = encodeURIComponent(landing);

describe("store affiliate links", () => {
  it("keeps Humble Impact links byte-identical", () => {
    expect(
      affiliateProductUrl(
        "https://humblebundle.com/store/example-game",
        humbleAffiliateConfig,
        "https://humblebundle.sjv.io/c/10/20/30?prodsku=example&intsrc=feed",
      ),
    ).toBe(
      "https://humblebundle.sjv.io/c/10/20/30?prodsku=example&u=https%3A%2F%2Fhumblebundle.com%2Fstore%2Fexample-game%3Futm_source%3Dtwo&intsrc=feed&subId1=two-store",
    );
  });

  it("links a configured store directly or with a named parameter", () => {
    expect(affiliateProductUrl(`${game}?ref=old#top`, epic)).toBe(landing);
    const param = { ...epic, linkMethod: "param" as const, paramName: "epic_creator_id" };
    expect(affiliateProductUrl(game, param)).toBe(`${game}?epic_creator_id=two-1&utm_source=two`);
    for (const bad of [{ paramName: null }, { paramName: "utm_source" }, { affiliateTag: null }])
      expect(affiliateProductUrl(game, { ...param, ...bad })).toBeNull();
  });

  it.each([
    ["https://two.sjv.io/c/1/2/3?u={url_encoded}&subId1={sub_id}", `?u=${encoded}&subId1=two-1`],
    ["https://two.pxf.io/c/1/2/3?u={url}", `?u=${landing}`],
    [
      "https://www.anrdoezrs.net/click-1-2?url={url_encoded}&sid={sub_id}",
      `?url=${encoded}&sid=two-1`,
    ],
    ["https://www.awin1.com/cread.php?awinmid=1&awinaffid=2&ued={url_encoded}", `&ued=${encoded}`],
    ["https://click.linksynergy.com/deeplink?id=a&mid=1&murl={url_encoded}", `&murl=${encoded}`],
    ["https://prf.hn/click/camref:abc/destination:{url_encoded}", `destination:${encoded}`],
    ["https://ad.admitad.com/g/abc/?ulp={url_encoded}", `?ulp=${encoded}`],
    ["https://clk.tradedoubler.com/click?p=1&a=2&url={url_encoded}", `&url=${encoded}`],
  ])("renders the network template %s", (link, tail) => {
    const href = affiliateProductUrl(game, {
      ...epic,
      linkMethod: "network_template",
      linkTemplate: link,
    });
    expect(href?.endsWith(tail)).toBe(true);
    expect(new URL(href!).hostname).toBe(new URL(link.replace(/\{[a-z_]+\}/g, "")).hostname);
  });

  it("refuses unknown hosts, lookalikes and malformed templates", () => {
    for (const link of [
      "https://evil.example/go?u={url_encoded}",
      "https://sjv.io.evil.example/go?u={url_encoded}",
      "https://a.b.sjv.io/go?u={url_encoded}",
      "https://www.awin1.com/other.php?ued={url_encoded}",
      "https://two.sjv.io/c/1?u={url_encoded}&v={url}",
      "https://two.sjv.io/c/1?subId1={sub_id}",
      "https://two.sjv.io/c/1?u={url_encoded}&x={redirect}",
      "https://two.sjv.io:8443/c/1?u={url_encoded}",
      "https://{url}/c/1",
      "http://two.sjv.io/c/1?u={url_encoded}",
      "https://two.sjv.io/c/1?x={url_encoded}",
      "https://two.sjv.io/c/1?u={url_encoded}&u=https://evil.example",
      "https://prf.hn/click/camref:a/destination:https%3A%2F%2Fevil.example?x={url_encoded}",
      "https://two.sjv.io/c/1?u=https://evil.example#{url_encoded}",
    ])
      expect(networkLink(link, landing, null)).toBeNull();
    expect(affiliateProductUrl(game, { ...epic, linkMethod: "network_template" })).toBeNull();
    const raw = networkLink(
      "https://two.pxf.io/c/1?u={url}",
      `${game}&u=https://evil.example`,
      null,
    );
    expect(new URL(raw!).searchParams.getAll("u")).toEqual([`${game}&u=https://evil.example`]);
    const escaped = `${game}%3Fref%3Ddemo`;
    const once = networkLink("https://two.pxf.io/c/1?u={url}", escaped, null);
    expect(new URL(once!).searchParams.get("u")).toBe(escaped);
    expect(networkDestination(once!)).toBe(escaped);
    expect(networkDestination(game)).toBeNull();
  });

  it("refuses product links off the store's allowlisted hosts", () => {
    for (const url of [
      "https://store.epicgames.com.evil.example/p/hades",
      "https://evil.example/?u=https://store.epicgames.com/p/hades",
      "http://store.epicgames.com/p/hades",
      "https://store.epicgames.com:444/p/hades",
      "https://name@store.epicgames.com/p/hades",
    ])
      expect(affiliateProductUrl(url, epic)).toBeNull();
    expect(affiliateProductUrl(game, { ...epic, productHosts: [] })).toBeNull();
    const doubled = affiliateProductUrl("https://store.epicgames.com//evil.example/p", epic);
    expect(new URL(doubled!).hostname).toBe("store.epicgames.com");
    expect(affiliateProductUrl(game, { ...epic, enabled: false })).toBeNull();
    expect(affiliateProductUrl(`${game}/${"é".repeat(350)}`, epic)).toBeNull();
  });
});
