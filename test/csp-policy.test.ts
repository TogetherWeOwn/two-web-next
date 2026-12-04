import { describe, expect, it } from "vitest";
import app from "./app";
import { LEAF_CRITICAL_CSS_SHA256 } from "../src/leaf-critical-css";
import type { Env } from "../src/env";

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/configured",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
};

function directives(res: Response): Record<string, string> {
  const csp = res.headers.get("content-security-policy");
  expect(csp).not.toBeNull();
  return Object.fromEntries(
    csp!.split(";").map((part) => {
      const [name, ...sources] = part.trim().split(/\s+/);
      return [name, sources.join(" ")];
    }),
  );
}

describe("route CSP (local fixtures, no DB)", () => {
  it("allows only the Cloudflare beacon paths on apex HTML", async () => {
    const apex = "https://togetherweown.com";
    const apexEnv = { ...env, APP_URL: apex };
    const page = await app.request(`${apex}/about`, {}, apexEnv);
    expect(page.status).toBe(200);
    expect(directives(page)["script-src"]).toBe(
      "'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/",
    );
    expect(directives(page)["connect-src"]).toBe("'self'");
    const api = await app.request(`${apex}/up`, {}, apexEnv);
    expect(directives(api)["script-src"]).toBe("'self'");
  });

  it.each(["GET", "HEAD"])("%s join permits only the Discord widget path", async (method) => {
    for (const path of ["/join", "/join?next=/events"]) {
      const res = await app.request(path, { method }, env);
      expect(res.status).toBe(200);
      const csp = directives(res);
      expect(csp["frame-src"]).toBe("https://discord.com/widget");
      expect(csp["default-src"]).toBe("'self'");
      expect(csp["script-src"]).toBe("'self'");
      expect(csp["style-src"]).toBe("'self'");
      expect(csp["font-src"]).toBe("'self'");
      expect(csp["frame-ancestors"]).toBe("'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      if (method === "GET") expect(await res.text()).toContain("https://discord.com/widget?id=");
    }
  });

  it.each(["GET", "HEAD"])(
    "%s content leaf allowlists only the inlined style hash",
    async (method) => {
      for (const path of ["/about", "/faq", "/rules", "/privacy"]) {
        const res = await app.request(path, { method }, env);
        expect(res.status).toBe(200);
        const csp = directives(res);
        expect(csp["style-src"]).toBe(`'self' 'sha256-${LEAF_CRITICAL_CSS_SHA256}'`);
        expect(csp["script-src"]).toBe("'self'");
        expect(res.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
        if (method === "GET") expect(await res.text()).toContain("<style>");
      }
    },
  );

  it.each(["GET", "HEAD"])("%s homepage cannot embed Discord", async (method) => {
    const res = await app.request("/", { method }, env);
    expect(res.status).toBe(200);
    expect(directives(res)["frame-src"]).toBe("'none'");
    if (method === "GET") expect(await res.text()).not.toContain("<iframe");
  });

  it.each([
    "/about",
    "/faq",
    "/privacy",
    "/join/discord",
    "/join/callback",
    "/join/recovery",
    "/join/",
    "/JOIN",
    "/admin",
    "/profile",
    "/missing",
  ])("%s does not gain iframe permission", async (path) => {
    const res = await app.request(path, {}, env);
    expect(directives(res)["frame-src"]).toBe("'none'");
  });

  it.each(["/", "/join"])("POST %s cannot gain the page's frame permission", async (path) => {
    const res = await app.request(path, { method: "POST" }, env);
    expect(directives(res)["frame-src"]).toBe("'none'");
  });

  it("shares configured exact image hosts across routes, without broad sources", async () => {
    const configured = {
      ...env,
      FEATURED_IMAGE_HOSTS:
        "images.unsplash.com,*.evil.com,localhost,10.0.0.1,evil.com;script-src *",
    };
    for (const path of ["/join", "/about", "/admin", "/missing"]) {
      const res = await app.request(path, {}, configured);
      expect(directives(res)["img-src"]).toBe(
        "'self' https://cdn.discordapp.com https://images.unsplash.com",
      );
      expect(directives(res)["script-src"]).toBe("'self'");
    }
    // No module-global configuration leaks between requests.
    expect(directives(await app.request("/about", {}, env))["img-src"]).toBe(
      "'self' https://cdn.discordapp.com",
    );
  });

  it.each([
    "localdomain",
    "localhost.localdomain",
    "cdn.localhost.localdomain",
    "alt",
    "images.alt",
    "cdn.images.alt",
    "corp",
    "images.corp",
    "cdn.images.corp",
    "mail",
    "images.mail",
    "cdn.images.mail",
  ])("omits configured reserved namespace %s from CSP", async (host) => {
    const configured = { ...env, FEATURED_IMAGE_HOSTS: `images.unsplash.com,${host}` };
    for (const path of ["/join", "/about"]) {
      const res = await app.request(path, {}, configured);
      expect(directives(res)["img-src"]).toBe(
        "'self' https://cdn.discordapp.com https://images.unsplash.com",
      );
    }
  });

  it.each(["[]", '["images.unsplash.com"]', "{}", '{"toString":null}', "42", "true"])(
    "serves safe CSP headers when FEATURED_IMAGE_HOSTS is JSON %s",
    async (json) => {
      const configured = { ...env, FEATURED_IMAGE_HOSTS: JSON.parse(json) };
      const res = await app.request("/join", {}, configured);
      expect(res.status).toBe(200);
      const csp = directives(res);
      expect(csp["img-src"]).toBe("'self' https://cdn.discordapp.com");
      expect(csp["script-src"]).toBe("'self'");
    },
  );

  it("reports through report-to only: the deprecated report-uri is gone", async () => {
    for (const path of ["/join", "/about"]) {
      const res = await app.request(path, {}, env);
      expect(directives(res)["report-uri"]).toBeUndefined();
      expect(directives(res)["report-to"]).toBe("csp-endpoint");
      expect(res.headers.get("reporting-endpoints")).toBe('csp-endpoint="/csp-reports"');
      expect(res.headers.get("report-to")).toBeNull();
    }
    const report = await app.request("/csp-reports", { method: "POST", body: "{}" }, env);
    expect(report.status).toBe(204);
    expect(directives(report)["frame-src"]).toBe("'none'");
  });
});
