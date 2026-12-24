// route-inventory: GET /tools/crossplay-checker
// route-inventory: GET /tools/crossplay-checker.md
// route-inventory: GET /terms
// route-inventory: GET /terms.md
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { llmsTxt } from "../src/ai-friendly/md";
import { CROSSPLAY_MARKDOWN, CROSSPLAY_PATH } from "../src/crossplay";
import type { Env } from "../src/env";
import { buildSitemapUrls, crawlableEvents, renderSitemap } from "../src/seo";
import {
  PUBLIC_ROUTE_SLOTS,
  TOOL_SLOTS,
  declareToolSlot,
  isPublicRouteSlot,
  supportedToolSlots,
  type ToolSlot,
} from "../src/seo-slots";

import { TERMS_UPDATED } from "../src/ai-friendly/terms";
import { requestApp } from "./helpers/fetch-app";

const APP_URL = "https://next.example.test";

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
      "/tools/game-picker",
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
      `${APP_URL}/tools/game-picker`,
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

describe("Terms of Use", () => {
  const unavailable = new Proxy(
    {},
    {
      get() {
        throw new Error("Terms routes must be independent of data stores");
      },
    },
  );
  const termsEnv = {
    APP_URL,
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    DB: unavailable,
    ADMIN_DB: unavailable,
    SESSION_STORE: unavailable,
    ROSTER_STORE: unavailable,
  } as unknown as Env;

  const source = readFileSync(new URL("../content/terms-of-use.md", import.meta.url), "utf8");

  it("serves static HTML with the date, fourteen sections and Markdown discovery", async () => {
    const response = await requestApp(
      "/terms",
      {
        headers: { cookie: "__Host-two_session=invalid.fixture" },
      },
      termsEnv,
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("content-security-policy")).toContain("style-src 'self';");
    const html = await response.text();
    expect(html).toContain('<h1 id="terms-heading">Terms of Use</h1>');
    expect(html).toContain(`<p class="policy-date">Last updated: ${TERMS_UPDATED}</p>`);
    expect(html).toContain('<meta name="two-terms-version" content="3"/>');
    expect(html).toContain(`rel="canonical" href="${APP_URL}/terms"`);
    expect(html).toMatch(/<link[^>]+type="text\/markdown"[^>]+href="\/terms\.md"/);
    expect(html).toContain('<a href="/privacy">Privacy Policy</a>');
    expect(html).toContain("<ul>\n<li>Harass");
    expect(html).toContain('<link rel="stylesheet" href="/theme.css"');
    expect(html).not.toContain("<style");
    expect(html).not.toContain("<script");
    expect(html.match(/<h2 id="[a-z-]+">\d+\. /g)).toHaveLength(14);
    const contactSections = html
      .split(/<h2 id="[a-z-]+">/)
      .slice(1)
      .filter((section) => section.includes("legal@two.gg"))
      .map((section) => section.split(".")[0]);
    expect(contactSections).toEqual(["8", "14"]);
  });

  it("serves the source verbatim as Markdown with HEAD and conditional reads", async () => {
    const response = await requestApp("/terms.md", {}, termsEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.getSetCookie()).toEqual([]);
    const markdown = await response.text();
    expect(markdown).toBe(
      source.replace("{date}", TERMS_UPDATED) +
        `\n> Canonical page: ${APP_URL}/terms · Markdown alternate: ${APP_URL}/terms.md\n`,
    );
    const etag = response.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    const head = await requestApp("/terms.md", { method: "HEAD" }, termsEnv);
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    expect(await head.text()).toBe("");
    const cached = await requestApp("/terms.md", { headers: { "if-none-match": etag } }, termsEnv);
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
  });

  it("publishes the approved sections and keeps the rest of the paragraphs around them", async () => {
    const markdown = await (await requestApp("/terms.md", {}, termsEnv)).text();
    for (const text of [
      "# Terms of Use\n\nLast updated: December 23, 2026\n\n## 1.",
      "\nTWO Gaming LLC runs Together We Own (TWO), a gaming community for adults at togetherweown.com. These Terms cover the website, go.two.gg short links and TWO Bot on Discord. Together, we call them the \"Service\". By joining TWO or signing in, you agree to these Terms and our [Privacy Policy](/privacy). If you don't agree, don't join or sign in.\n",
      "\nTWO is open only to adults aged 18 or older who live outside the EU/EEA and the UK. By joining, you confirm that this is true for you. You also need a Discord account in good standing,",
      "in the 12 months before the claim. If you are a consumer, you keep every right your local law gives you, and these limits apply only as far as that law allows.\n",
      "## 12. Changes\n\nWhen we change these Terms, we update this page and the date at the top. We give any notice the law requires.\n\n## 13.",
    ])
      expect(markdown).toContain(text);
    expect(markdown).not.toContain("14 days");
    expect(markdown).not.toContain("consumer in the EU or UK");
  });

  it("lists Terms in the sitemap and links both representations from llms.txt", async () => {
    const sitemap = await requestApp("/sitemap_index.xml", {}, { APP_URL } as Env);
    expect(sitemap.status).toBe(200);
    expect(await sitemap.text()).toContain(`<loc>${APP_URL}/terms</loc>`);
    const response = await requestApp("/llms.txt", {}, termsEnv);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      `- [Terms of Use](${APP_URL}/terms): Terms for using Together We Own, operated by TWO Gaming LLC. Markdown: ${APP_URL}/terms.md`,
    );
  });

  it("shows the operator and both legal links in the public footer", async () => {
    const response = await requestApp("/terms", {}, termsEnv);
    const footer = (await response.text()).match(/<footer\b[^>]*>[\s\S]*?<\/footer>/)?.[0];
    expect(footer).toContain("© TWO Gaming LLC");
    expect(footer).toContain('<a href="/privacy">Privacy</a>');
    expect(footer).toContain('<a href="/terms">Terms</a>');
    expect(footer).not.toMatch(/\b\d{5}\b/);
  });
});
