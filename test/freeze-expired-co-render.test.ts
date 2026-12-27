// route-inventory: GET /join/callback
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
import app from "./helpers/site-app";
import type { Env } from "../src/env";
import { FREEZE_BANNER_TESTID, withFreezeBanner } from "../src/freeze-banner";
import { EXPIRED_WRITE_COOKIE, withExpiredWriteBanner } from "../src/write-recovery";

const SECRET = "local-fixture-secret-at-least-32-bytes-long";
const APP_URL = "https://next.example.test";
const DATES = "12–14 Oct UTC";
const PUBLIC_CACHE = "public, max-age=3600";

const DOCUMENT_BODY = "<html><body><main>Document</main></body></html>";
const FRAGMENT_BODY = "<main>Fragment only</main>";

const offlineEnv = { APP_URL, SESSION_SECRET: SECRET };
const freezeEnv = { ...offlineEnv, FREEZE_BANNER_ENABLED: "true", FREEZE_BANNER_DATES: DATES };

const mountedEnv: Env = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: SECRET,
  FREEZE_BANNER_ENABLED: "true",
  FREEZE_BANNER_DATES: DATES,
};

const signed = async (value: string) =>
  (await serializeSigned(EXPIRED_WRITE_COOKIE, value, SECRET, { path: "/", secure: true })).split(
    ";",
  )[0]!;
const cleared = (res: Response) =>
  res.headers
    .getSetCookie()
    .some((c) => c.startsWith(`${EXPIRED_WRITE_COOKIE}=`) && /Max-Age=0/i.test(c));
const occurrences = (html: string, testid: string) =>
  html.split(`data-testid="${testid}"`).length - 1;

async function render(
  path: string,
  init: RequestInit,
  env: typeof offlineEnv & Pick<Env, "FREEZE_BANNER_ENABLED" | "FREEZE_BANNER_DATES">,
  { body = DOCUMENT_BODY, status = 200, type = "text/html" } = {},
) {
  const request = new Request(new URL(path, APP_URL), init);
  const response = new Response(body, {
    status,
    headers: { "content-type": type, "cache-control": PUBLIC_CACHE },
  });
  const framed = await withFreezeBanner(request, path, env, response);
  return withExpiredWriteBanner(request, path, env, framed);
}

describe("freeze + expired-write co-render", () => {
  it("renders both banners inside <main> and goes private with Vary: Cookie", async () => {
    const res = await render(
      "/page",
      { headers: { cookie: await signed("restored|/profile") } },
      freezeEnv,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(occurrences(html, FREEZE_BANNER_TESTID)).toBe(1);
    expect(occurrences(html, "auth-error")).toBe(1);
    expect(html).toContain(DATES);
    expect(html).toContain('href="/privacy"');
    expect(html).not.toContain("/auth/recover");
    const banner = html.match(/<div[^>]*data-testid="auth-error"[^>]*>.*?<\/div>/s)?.[0];
    expect(banner).toBeDefined();
    expect(banner).not.toContain("<a ");
    const main = html.indexOf("<main>");
    expect(main).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="auth-error"')).toBeGreaterThan(main);
    expect(html.indexOf(`data-testid="${FREEZE_BANNER_TESTID}"`)).toBeGreaterThan(
      html.indexOf('data-testid="auth-error"'),
    );
    expect(cleared(res)).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("vary")).toBe("Cookie");
  });

  it("the notice is one-shot: the next read keeps only the freeze banner and shared cache", async () => {
    const res = await render("/page", {}, freezeEnv);
    const html = await res.text();
    expect(occurrences(html, FREEZE_BANNER_TESTID)).toBe(1);
    expect(html).not.toContain("auth-error");
    expect(res.headers.get("cache-control")).toBe(PUBLIC_CACHE);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("freeze off without a notice leaves the document byte-identical", async () => {
    const res = await render("/page", {}, offlineEnv);
    expect(await res.text()).toBe(DOCUMENT_BODY);
    expect(res.headers.get("cache-control")).toBe(PUBLIC_CACHE);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("expired-write gates keep the notice pending: POST, non-200, non-HTML, auth page, fragment", async () => {
    const cookie = await signed("restored|/profile");
    const cases: Array<[string, Response, string]> = [
      [
        "POST",
        await render("/page", { method: "POST", headers: { cookie } }, freezeEnv),
        DOCUMENT_BODY,
      ],
      [
        "non-200",
        await render("/stale", { headers: { cookie } }, freezeEnv, { status: 404 }),
        DOCUMENT_BODY,
      ],
      [
        "non-HTML",
        await render("/plain", { headers: { cookie } }, freezeEnv, { type: "text/plain" }),
        DOCUMENT_BODY,
      ],
      ["auth page", await render("/auth/login", { headers: { cookie } }, freezeEnv), DOCUMENT_BODY],
      [
        "fragment",
        await render("/fragment", { headers: { cookie } }, freezeEnv, { body: FRAGMENT_BODY }),
        FRAGMENT_BODY,
      ],
    ];
    for (const [name, res, body] of cases) {
      expect(await res.text(), name).toBe(body);
      expect(res.headers.getSetCookie(), name).toEqual([]);
    }
  });

  it("Kit /join/callback co-renders both banners inside <main> when freeze is on", async () => {
    const res = await app.request(
      "/join/callback?error=access_denied",
      { headers: { cookie: await signed("restored|/profile") } },
      mountedEnv,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(occurrences(html, FREEZE_BANNER_TESTID)).toBe(1);
    expect(occurrences(html, "auth-error")).toBe(1);
    const main = html.indexOf("<main");
    expect(main).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="auth-error"')).toBeGreaterThan(main);
    expect(html.indexOf(`data-testid="${FREEZE_BANNER_TESTID}"`)).toBeGreaterThan(main);
    expect(cleared(res)).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("vary")).toBe("Cookie");
  });
});
