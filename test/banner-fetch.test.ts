// Fetch transformers behind both document banners: the Kit /join/callback route
// applies them to a plain Response with no Hono Context.
import { expect, it } from "vitest";
import { FREEZE_BANNER_TESTID, withFreezeBanner } from "../src/freeze-banner";
import { expiredWriteCookie, withExpiredWriteBanner } from "../src/write-recovery";

const SECRET = "local-fixture-secret-at-least-32-bytes-long";
const freeze = { FREEZE_BANNER_ENABLED: "true", FREEZE_BANNER_DATES: "1–3 May" };
const page = (headers: HeadersInit = {}) =>
  new Response("<html><body><main>Document</main></body></html>", {
    headers: { "content-type": "text/html", "set-cookie": "kept=1; Path=/", ...headers },
  });
const get = async (cookie = "", method = "GET") =>
  new Request("https://next.example.test/join/callback", { method, headers: { cookie } });

it("injects both banners in Hono's order and clears the restored notice", async () => {
  const restored = (await expiredWriteCookie("restored", "/profile", SECRET)).split(";")[0]!;
  const request = await get(restored);
  const framed = await withFreezeBanner(request, "/join/callback", freeze, page());
  const res = await withExpiredWriteBanner(
    request,
    "/join/callback",
    { SESSION_SECRET: SECRET },
    framed,
  );
  const html = await res.text();
  const restoredAt = html.indexOf('data-testid="auth-error"');
  const freezeAt = html.indexOf(`data-testid="${FREEZE_BANNER_TESTID}"`);
  expect(restoredAt).toBeGreaterThan(-1);
  expect(freezeAt).toBeGreaterThan(restoredAt);
  expect(res.headers.getSetCookie()).toEqual([
    "kept=1; Path=/",
    "__Host-two_expired_write=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
  ]);
  expect(res.headers.get("cache-control")).toBe("no-store, private");
  expect(res.headers.get("vary")).toBe("Cookie");
});

it("returns the same response for HEAD, auth paths and pages without a notice", async () => {
  const restored = (await expiredWriteCookie("restored", "/profile", SECRET)).split(";")[0]!;
  for (const [request, path] of [
    [await get(restored, "HEAD"), "/join/callback"],
    [await get(restored), "/auth/discord/callback"],
    [await get(), "/join/callback"],
  ] as const) {
    const original = page();
    expect(await withExpiredWriteBanner(request, path, { SESSION_SECRET: SECRET }, original)).toBe(
      original,
    );
  }
  const original = page();
  expect(await withFreezeBanner(await get(), "/join/callback", {}, original)).toBe(original);
});
