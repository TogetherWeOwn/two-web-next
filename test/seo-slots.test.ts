// route-inventory: GET /tools/crossplay-checker
// route-inventory: GET /tools/crossplay-checker.md
import { describe, expect, it } from "vitest";
import { llmsTxt } from "../src/ai-friendly/md";
import { CROSSPLAY_MARKDOWN, CROSSPLAY_PATH } from "../src/crossplay";
import type { Env } from "../src/env";
import { requestApp } from "./helpers/fetch-app";
import { buildSitemapUrls, crawlableEvents, renderSitemap } from "../src/seo";
import {
  PUBLIC_ROUTE_SLOTS,
  TOOL_SLOTS,
  declareToolSlot,
  isPublicRouteSlot,
  supportedToolSlots,
  type ToolSlot,
} from "../src/seo-slots";

const APP_URL = "https://next.example.test";

// Member, admin, draft and API paths: no machine surface may name them.
const PRIVATE_PATHS = [
  "/events/past",
  "/events.json",
  "/profile",
  "/members/101",
  "/leaderboards/members",
  "/admin",
  "/admin/events",
  "/admin/featured/1",
  "/join/discord",
  "/join/callback",
  "/auth/discord",
  "/auth/recover",
  "/api/public/events",
  "/logout",
];

const readEvents: ToolSlot = {
  name: "list_public_events",
  route: "/events",
  method: "GET",
  auth: "public",
  confirmation: "none",
};

describe("public route slots", () => {
  it("lists the sitemap pages in their shipped order", () => {
    expect(Object.keys(PUBLIC_ROUTE_SLOTS)).toEqual([
      "/",
      "/join",
      "/events",
      "/about",
      "/faq",
      "/rules",
      "/privacy",
      "/terms",
      "/tools/crossplay-checker",
      "/tools/timezone-planner",
    ]);
  });

  it("drives the static sitemap entries from the slots", () => {
    const locs = buildSitemapUrls(APP_URL, []).map((u) => u.loc);
    expect(locs).toEqual([
      `${APP_URL}/`,
      `${APP_URL}/join`,
      `${APP_URL}/events`,
      `${APP_URL}/about`,
      `${APP_URL}/faq`,
      `${APP_URL}/rules`,
      `${APP_URL}/privacy`,
      `${APP_URL}/terms`,
      `${APP_URL}/tools/crossplay-checker`,
      `${APP_URL}/tools/timezone-planner`,
    ]);
  });

  it.each(PRIVATE_PATHS)("never admits %s as a public slot", (path) => {
    expect(isPublicRouteSlot(path)).toBe(false);
  });

  it("keeps every private path out of the sitemap and llms.txt", () => {
    const sitemap = renderSitemap(
      buildSitemapUrls(
        APP_URL,
        crawlableEvents([{ key: "K1", status: "published", updatedAt: null }]),
      ),
    );
    const llms = llmsTxt(APP_URL);
    for (const path of PRIVATE_PATHS) {
      expect(sitemap).not.toContain(`${APP_URL}${path}`);
      expect(llms).not.toContain(`${APP_URL}${path}`);
    }
  });

  it("keeps the auth-required events JSON off every machine surface", () => {
    const sitemap = renderSitemap(buildSitemapUrls(APP_URL, []));
    expect(sitemap).not.toContain("events.json");
    expect(llmsTxt(APP_URL)).not.toContain("events.json");
  });
});

describe("AI tool slots", () => {
  it("declares no tools until an approved AI card adds one", () => {
    expect(TOOL_SLOTS).toEqual([]);
  });

  it("accepts a read-only tool on a public slot", () => {
    expect(declareToolSlot(readEvents)).toEqual(readEvents);
  });

  it("refuses a tool on a route outside the public slots", () => {
    for (const route of ["/events.json", "/profile", "/events/past"]) {
      expect(() => declareToolSlot({ ...readEvents, route } as unknown as ToolSlot)).toThrow(
        /not a public slot/,
      );
    }
  });

  it("refuses any non-GET tool until a card widens the contract", () => {
    expect(() => declareToolSlot({ ...readEvents, method: "POST" } as unknown as ToolSlot)).toThrow(
      /read-only/,
    );
  });

  it("refuses a tool that asks for session auth", () => {
    expect(() =>
      declareToolSlot({ ...readEvents, auth: "session" } as unknown as ToolSlot),
    ).toThrow(/public auth/);
  });

  it("is absent when the server route it calls is not supported", () => {
    expect(supportedToolSlots([readEvents], () => false)).toEqual([]);
    expect(supportedToolSlots([readEvents], (route) => route === "/events")).toEqual([readEvents]);
  });
});

const origin = "https://togetherweown.com";
const env = { APP_URL: origin } as Env;

describe("public crossplay discovery", () => {
  it("renders a canonical SSR answer with no cookie or tracking script", async () => {
    const response = await requestApp(
      `${CROSSPLAY_PATH}?game=deep-rock-galactic&platforms=ps5-xbox`,
      {},
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await response.text();
    expect(html).toContain(`rel="canonical" href="${origin}${CROSSPLAY_PATH}"`);
    expect(html).toContain("No · PS5 + Xbox Series X|S");
    expect(html).toContain('href="/join?source=seo_tool_crossplay"');
    expect(html).not.toMatch(/Sunday Squad|1998|<script\s+src=/);
    const schema = html.match(/data-testid="crossplay-jsonld">([^<]+)<\/script>/)?.[1];
    expect(JSON.parse(schema ?? "null")).toMatchObject({
      "@type": "WebApplication",
      applicationCategory: "UtilitiesApplication",
      operatingSystem: "Any",
      isAccessibleForFree: true,
      publisher: { "@id": `${origin}/#organization` },
    });

    const miss = await requestApp(`${CROSSPLAY_PATH}?q=unknown%40example.test`, {}, env);
    expect(miss.headers.get("cache-control")).toBe("private, no-store");
    expect(await miss.text()).not.toContain("unknown@example.test");
  });

  it("serves cacheable Markdown and advertises the checker in both discovery documents", async () => {
    const markdown = await requestApp(CROSSPLAY_MARKDOWN, {}, env);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("set-cookie")).toBeNull();
    const copy = await markdown.text();
    expect(copy).toContain("PC (Microsoft Store) + Xbox Series X|S / PC (Steam) / PS5");
    expect(copy).toContain(`${origin}${CROSSPLAY_PATH}?game=helldivers-2`);
    expect(copy).not.toMatch(/Sunday Squad|1998/);
    const etag = markdown.headers.get("etag");
    expect(etag).toBeTruthy();
    if (!etag) throw new Error("Missing Markdown ETag");
    const conditional = await requestApp(
      CROSSPLAY_MARKDOWN,
      { headers: { "if-none-match": etag } },
      env,
    );
    expect(conditional.status).toBe(304);
    const llms = await requestApp("/llms.txt", {}, env);
    expect(await llms.text()).toContain(`[Crossplay checker](${origin}${CROSSPLAY_PATH})`);
    const sitemap = await requestApp("/sitemap_index.xml", {}, env);
    expect(await sitemap.text()).toContain(`<loc>${origin}${CROSSPLAY_PATH}</loc>`);
  });
});
