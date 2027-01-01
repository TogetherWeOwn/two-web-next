import { describe, expect, it } from "vitest";
import { crawlablePath, EXPLORE_ORIGIN, landedOffOrigin } from "../e2e/explore/crawl-utils.mjs";

const from = `${EXPLORE_ORIGIN}/events`;

describe("e2e/explore/crawl-utils.mjs", () => {
  it("keeps same-origin HTML paths and drops fragments", () => {
    expect(crawlablePath("/rules#top", from)).toBe("/rules");
    expect(crawlablePath(`${EXPLORE_ORIGIN}/e/abc`, from)).toBe("/e/abc");
  });

  it("refuses other origins, including production", () => {
    expect(crawlablePath("https://togetherweown.com/rules", from)).toBeNull();
    expect(crawlablePath("https://discord.com/invite/x", from)).toBeNull();
  });

  it("skips sign-in, Discord, admin and feed paths", () => {
    for (const p of [
      "/auth/discord",
      "/join/discord",
      "/discord",
      "/discord/",
      "/login",
      "/profile",
      "/admin/x",
      "/events.ics",
      "/events.rss",
      "/sitemap_index.xml",
    ])
      expect(crawlablePath(p, from), p).toBeNull();
  });

  it("keeps only small pagination queries", () => {
    expect(crawlablePath("/events/past?page=2", from)).toBe("/events/past?page=2");
    expect(crawlablePath("/events/past?page=9999", from)).toBe("/events/past");
    expect(crawlablePath("/events?q=x&page=2", from)).toBe("/events");
  });

  it("lands off-origin only for http(s) URLs away from staging", () => {
    expect(landedOffOrigin(`${EXPLORE_ORIGIN}/rules`)).toBe(false);
    expect(landedOffOrigin("https://discord.gg/x")).toBe(true);
    expect(landedOffOrigin("about:blank")).toBe(false);
    expect(landedOffOrigin("chrome-error://chromewebdata/")).toBe(false);
    expect(landedOffOrigin("not a url")).toBe(false);
  });
});
