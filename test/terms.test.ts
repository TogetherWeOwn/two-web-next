// route-inventory: GET /terms
// route-inventory: GET /terms.md
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { fetchKitStaticText } from "../src/static-public";
import { TERMS_EFFECTIVE_DATE_UTC } from "../src/terms";
import { TERMS_SOURCE } from "../src/terms-content";
import app from "./app";

const APP_URL = "https://next.example.test";
const unavailable = new Proxy(
  {},
  {
    get() {
      throw new Error("Terms routes must be independent of data stores");
    },
  },
);
const env = {
  APP_URL,
  DB: unavailable,
  ADMIN_DB: unavailable,
  SESSION_STORE: unavailable,
  ROSTER_STORE: unavailable,
} as unknown as Env;

const source = readFileSync(new URL("../content/terms-of-use.md", import.meta.url), "utf8");

describe("Terms of Use", () => {
  it("serves static HTML with the date, fourteen sections and Markdown discovery", async () => {
    const response = await app.request(
      "/terms",
      {
        headers: { cookie: "__Host-two_session=invalid.fixture" },
      },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("content-security-policy")).toContain("style-src 'self' 'sha256-");
    const html = await response.text();
    expect(html).toContain('<h1 id="terms-heading">Together We Own Terms of Use</h1>');
    expect(html).toContain(
      `<time datetime="${TERMS_EFFECTIVE_DATE_UTC}">${TERMS_EFFECTIVE_DATE_UTC}</time>`,
    );
    expect(html).toContain(`rel="canonical" href="${APP_URL}/terms"`);
    expect(html).toMatch(/<link[^>]+type="text\/markdown"[^>]+href="\/terms\.md"/);
    expect(html).toContain('<a href="/privacy">Privacy Policy</a>');
    expect(html).toContain("<ul>\n<li>harass");
    expect(html).not.toContain("<script");
    expect(html.match(/<h2>\d+\. /g)).toHaveLength(14);
    const addressSections = html
      .split("<h2>")
      .slice(1)
      .filter((section) => section.includes("76541"))
      .map((section) => section.split(".")[0]);
    expect(addressSections).toEqual(["1", "8", "14"]);
  });

  it("serves the source verbatim as Markdown with matching validators on both renderers", async () => {
    expect(TERMS_SOURCE).toBe(source);
    const request = new Request(`${APP_URL}/terms.md`);
    const hono = await app.request(request, {}, env);
    const kit = await fetchKitStaticText(request, env);
    expect(hono.status).toBe(200);
    expect(kit?.status).toBe(200);
    expect(hono.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(hono.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(hono.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(hono.headers.getSetCookie()).toEqual([]);
    const markdown = await hono.text();
    expect(markdown).toBe(
      source.replace("{date the page goes live}", TERMS_EFFECTIVE_DATE_UTC) +
        `\n> Canonical page: ${APP_URL}/terms · Markdown alternate: ${APP_URL}/terms.md\n`,
    );
    expect(await kit?.text()).toBe(markdown);
    const etag = hono.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    expect(kit?.headers.get("etag")).toBe(etag);
    const head = await fetchKitStaticText(new Request(request, { method: "HEAD" }), env);
    expect(head?.status).toBe(200);
    expect(head?.headers.get("etag")).toBe(etag);
    expect(await head?.text()).toBe("");
    const cached = await app.request("/terms.md", { headers: { "if-none-match": etag } }, env);
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
  });

  it("links both representations from llms.txt", async () => {
    const response = await app.request("/llms.txt", {}, env);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      `- [Terms of Use](${APP_URL}/terms): Terms for using Together We Own, operated by TWO Gaming LLC. Markdown: ${APP_URL}/terms.md`,
    );
  });

  it("shows the operator and both legal links in the public footer", async () => {
    const response = await app.request("/terms", {}, env);
    const footer = (await response.text()).match(/<footer>[\s\S]*?<\/footer>/)?.[0];
    expect(footer).toContain("© TWO Gaming LLC");
    expect(footer).toContain('<a href="/privacy">Privacy</a>');
    expect(footer).toContain('<a href="/terms">Terms</a>');
    expect(footer).not.toContain("76541");
  });
});
