// route-inventory: GET /privacy
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import app from "./app";
import { TERMS_EFFECTIVE_DATE_UTC } from "../src/ai-friendly/terms";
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
  it("renders v16 with zero queries: 200 with the app DB down, no cookies, CSP present", async () => {
    const res = await app.request("/privacy", {}, noDbEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.getSetCookie()).toHaveLength(0);
    const html = await res.text();
    expect(html).toContain('data-testid="privacy-version"');
    expect(html).toContain('data-testid="privacy-version">Version 16');
    expect(html).toContain('data-testid="privacy-policy"');
    expect(html).toContain(
      '<div data-testid="privacy-policy"><p><strong>Effective 2026-12-23</strong></p>\n<h2>What changes for members</h2>\n<p>The general opt-out from counting Discord activity ends on the date above.',
    );
    expect(html).toContain("If you use <code>/privacy opt-out</code> and name a legal right");
    expect(html).toContain("our network status page and the sign-in page at webmail.two.gg");
    expect(html).toContain("<h2>Music in voice channels</h2>");
    expect(html).toContain("Our settings use Global Privacy Control to skip measurement.");
    expect(html).toContain("<h2>What deletion does</h2>");
  });

  it("publishes no editor notes, Discord screen text or unfilled date", async () => {
    for (const path of ["/privacy", "/privacy.md", "/terms", "/terms.md"]) {
      const body = await (await app.request(path, {}, noDbEnv)).text();
      for (const leak of [
        "{effective date}",
        "decisions.md",
        "opt-out-status",
        "What affects rollout",
        "representatives",
        "Discord membership screen",
        "sha256",
        "/home/",
      ])
        expect(body, `${path}: ${leak}`).not.toContain(leak);
      expect(body, path).toContain("2026-12-23");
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
    expect(await res.text()).toContain("Version 16");
  });

  it("appears in the sitemap crawl set at 0.7 (parity matrix §1)", async () => {
    const xml = await (await app.request("/sitemap_index.xml", {}, env)).text();
    expect(xml).toContain("<loc>https://next.example.test/privacy</loc>");
  });
});

describe("policy versioning contract", () => {
  it("pins Version 16 to its content file and retains v1 through v15", () => {
    expect(POLICY_VERSION).toBe(16);
    expect(POLICY_FILE).toBe("content/privacy-policy-v16.md");
    expect(POLICY_MARKDOWN.startsWith("**Effective 2026-12-23**\n\n## What changes")).toBe(true);
    for (let version = 1; version < 16; version++)
      expect(existsSync(resolve(root, `content/privacy-policy-v${version}.md`))).toBe(true);
  });

  it("takes effect on the same date as the Terms", () => {
    expect(POLICY_MARKDOWN).toContain(`**Effective ${TERMS_EFFECTIVE_DATE_UTC}**`);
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
    expect(html).toContain("<h2>Title</h2>");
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
