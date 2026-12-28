// route-inventory: GET /privacy
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import app from "./app";
import { TERMS_UPDATED } from "../src/ai-friendly/terms";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import { POLICY_FILE, POLICY_VERSION, renderPolicyMarkdown } from "../src/privacy";
import type { Env } from "../src/env";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/configured",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
};

const noDbEnv = {
  ...env,
  DATABASE_URL: "postgres://agent-testdb:5432/unused",
  SESSION_STORE: new Proxy(
    {},
    {
      get: () => {
        throw new Error("privacy must not touch the session store");
      },
    },
  ),
  ROSTER_STORE: new Proxy(
    {},
    {
      get: () => {
        throw new Error("privacy must not touch the roster store");
      },
    },
  ),
} as unknown as Env;

describe("/privacy versioned policy page (N1)", () => {
  it("renders v19 with zero queries: 200 with the app DB down, no cookies, CSP present", async () => {
    const res = await app.request("/privacy", {}, noDbEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.getSetCookie()).toHaveLength(0);
    const html = await res.text();
    expect(html).toContain('<meta name="two-policy-version" content="19"/>');
    expect(html).toContain('<h1 id="privacy-heading">Privacy Policy</h1>');
    expect(html).toContain('data-testid="privacy-policy"');
    expect(html).toContain(
      '<p class="policy-date">Last updated: December 27, 2026</p>\n<nav class="policy-contents" aria-label="Contents">',
    );
    expect(html).toContain("If you use <code>/privacy opt-out</code> and name a legal right");
    expect(html).toContain("our network status page and the sign-in page at webmail.two.gg");
    expect(html).toContain(
      '<h2 id="who-receives-your-information">4. Who receives your information</h2>',
    );
    expect(html).toContain(
      "We skip Cloudflare Web Analytics measurements when your browser sends Global Privacy Control.",
    );
    expect(html).toContain('<h2 id="deleting-your-data">8. Deleting your data</h2>');
  });

  it("publishes no editor notes, Discord screen text or unfilled date", async () => {
    for (const path of ["/privacy", "/privacy.md", "/terms", "/terms.md"]) {
      const body = await (await app.request(path, {}, noDbEnv)).text();
      for (const leak of [
        "{effective date}",
        "{date}",
        "decisions.md",
        "opt-out-status",
        "What affects rollout",
        "representatives",
        "Discord membership screen",
        "sha256",
        "/home/",
      ])
        expect(body, `${path}: ${leak}`).not.toContain(leak);
      const date = path.startsWith("/privacy") ? "December 27, 2026" : "December 23, 2026";
      expect(body, path).toContain(`Last updated: ${date}`);
    }
  });

  it("ships no JavaScript on the page", async () => {
    const html = await (await app.request("/privacy", {}, noDbEnv)).text();
    expect(html).not.toContain("<script");
  });

  it("ignores a session cookie: no rotation, no personalization", async () => {
    const forged = `__Host-two_session=${encodeURIComponent("two_forged-token")}.bad`;
    const res = await app.request("/privacy", { headers: { cookie: forged } }, noDbEnv);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect(await res.text()).toContain("How we use your information");
  });

  it("appears in the sitemap crawl set at 0.7 (parity matrix §1)", async () => {
    const xml = await (await app.request("/sitemap_index.xml", {}, env)).text();
    expect(xml).toContain("<loc>https://next.example.test/privacy</loc>");
  });
});

describe("policy versioning contract", () => {
  it("pins Version 19 to its content file and retains v1 through v18", () => {
    expect(POLICY_VERSION).toBe(19);
    expect(POLICY_FILE).toBe("content/privacy-policy-v19.md");
    expect(
      POLICY_MARKDOWN.startsWith("# Privacy Policy\n\nLast updated: December 27, 2026\n\n## 1. "),
    ).toBe(true);
    for (let version = 1; version < 19; version++)
      expect(existsSync(resolve(root, `content/privacy-policy-v${version}.md`))).toBe(true);
  });

  it("keeps the publication dates of the Privacy Policy and Terms separate", () => {
    expect(POLICY_MARKDOWN).toContain("Last updated: December 27, 2026\n");
    expect(TERMS_UPDATED).toBe("December 23, 2026");
  });

  it("drops the legacy-stack claims", () => {
    expect(POLICY_MARKDOWN).not.toContain("guilds.members.read");
    expect(POLICY_MARKDOWN).not.toContain("XSRF");
    expect(POLICY_MARKDOWN).not.toContain("Livewire");
  });

  it("renders headings, bold, code, and wrapped list items", () => {
    const html = renderPolicyMarkdown(
      "## Title\n\nHello **bold** and `code`.\n\n- **First item** — lead,\n  wrapped continuation.\n- Second.\n",
    );
    expect(html).toContain('<h2 id="title">Title</h2>');
    expect(html).toContain("<p>Hello <strong>bold</strong> and <code>code</code>.</p>");
    expect(html).toContain("<li><strong>First item</strong> — lead, wrapped continuation.</li>");
  });

  it("escapes everything it does not understand: no raw HTML passthrough", () => {
    const html = renderPolicyMarkdown('# Not an h1\n\n<script>alert("x")</script>\n\n**unclosed\n');
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
