import siteApp from "./helpers/site-app";
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
import {
  takeExpiredWrite,
  EXPIRED_WRITE_COOKIE,
  withExpiredWriteBanner,
  expiredWriteResponse,
  expiredWriteCookie,
  recoveryUrl,
} from "../src/write-recovery";

const SECRET = "local-fixture-secret-at-least-32-bytes-long";
const APP_URL = "https://next.example.test";
const env = { APP_URL, SESSION_SECRET: SECRET };

const signed = async (value: string) =>
  (await serializeSigned(EXPIRED_WRITE_COOKIE, value, SECRET, { path: "/", secure: true })).split(
    ";",
  )[0]!;
const cleared = (res: Response) =>
  res.headers
    .getSetCookie()
    .some((c) => c.startsWith(EXPIRED_WRITE_COOKIE + "=") && /Max-Age=0/i.test(c));

describe("recoveryUrl", () => {
  it("preserves a safe destination with its query", () => {
    expect(recoveryUrl("/profile?edit=1")).toBe("/auth/recover?next=%2Fprofile%3Fedit%3D1");
    expect(recoveryUrl("/events")).toBe("/auth/recover?next=%2Fevents");
  });

  it.each([
    "https://evil.example/",
    "//evil.example/",
    "/\\evil",
    "javascript:alert(1)",
    "",
    " /profile",
  ])("refuses hostile or blank next %s to the profile fallback", (next) => {
    expect(recoveryUrl(next)).toBe("/auth/recover?next=%2Fprofile");
  });
});

describe("takeExpiredWrite", () => {
  const consume = (cookie?: string) =>
    takeExpiredWrite(new Request(APP_URL, { headers: cookie ? { cookie } : {} }), SECRET);

  it("returns the pending destination and clears the cookie", async () => {
    const { next, cookie } = await consume(await signed("pending|/profile?edit=1"));
    expect(next).toBe("/profile?edit=1");
    expect(cookie).toContain(EXPIRED_WRITE_COOKIE + "=; Max-Age=0");
  });

  it.each([
    "pending|https://evil.example/",
    "pending|//evil.example/",
    "pending|",
    "restored|/profile",
    "pending",
    "restored",
  ])("ignores unsafe, expired or empty destinations and clears %s", async (value) => {
    const { next, cookie } = await consume(await signed(value));
    expect(next).toBeNull();
    expect(cookie).toContain(EXPIRED_WRITE_COOKIE + "=; Max-Age=0");
  });

  it("ignores a forged unsigned cookie", async () => {
    expect((await consume(EXPIRED_WRITE_COOKIE + "=forged")).next).toBeNull();
  });

  it("returns null when no cookie is present", async () => {
    expect((await consume()).next).toBeNull();
  });
});

const document = "<html><body><main>Document</main></body></html>";
function bannerPage(body: string, status = 200, contentType = "text/html") {
  return (path: string, init: RequestInit) =>
    withExpiredWriteBanner(
      new Request(new URL(path, APP_URL), init),
      path,
      env,
      new Response(body, { status, headers: { "content-type": contentType } }),
    );
}

describe("expiredWriteCookie", () => {
  it.each(["pending", "restored"] as const)(
    "uses the signed Set-Cookie format for a %s notice",
    async (state) => {
      expect(await expiredWriteCookie(state, "/profile?edit=1", SECRET)).toBe(
        await serializeSigned(EXPIRED_WRITE_COOKIE, `${state}|/profile?edit=1`, SECRET, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
          maxAge: 600,
        }),
      );
    },
  );

  it("sets a restored notice that the banner renders exactly once", async () => {
    const pair = (await expiredWriteCookie("restored", "/profile?edit=1", SECRET)).split(";")[0]!;
    const page = await bannerPage(document)("/page", { headers: { cookie: pair } });
    expect(await page.text()).toContain('data-testid="auth-error"');
    expect(cleared(page)).toBe(true);
  });
});

describe("GET /auth/recover", () => {
  const app = siteApp;

  it("carries a safe destination into the intended cookie and the login link, arming no pending notice", async () => {
    const res = await app.request("/auth/recover?next=%2Fprofile%3Fedit%3D1", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    const html = await res.text();
    expect(html).toContain("Your earlier changes were not saved");
    expect(html).toContain('href="/auth/discord?next=%2Fprofile%3Fedit%3D1"');
    expect(html).not.toContain("Unsaved");
    const set = res.headers.getSetCookie();
    expect(set.some((c) => c.startsWith("__Host-two_login_intended="))).toBe(true);
    expect(set.some((c) => c.startsWith(EXPIRED_WRITE_COOKIE + "="))).toBe(false);
  });

  it.each(["https://evil.example/", "//evil.example/", ""])(
    "falls back to /profile for hostile or blank next %s",
    async (next) => {
      const res = await app.request("/auth/recover?next=" + encodeURIComponent(next), {}, env);
      const html = await res.text();
      expect(html).toContain('href="/auth/discord?next=%2Fprofile"');
      expect(html).not.toContain("evil.example");
    },
  );
});

describe("expiredWriteResponse", () => {
  function bounce(path: string, init: RequestInit, jsonOnly = false) {
    return expiredWriteResponse(
      new Request(new URL(path, APP_URL), init),
      path,
      env,
      undefined,
      jsonOnly,
    );
  }

  it("a JSON-only route keeps 401 with a recovery link and no redirect", async () => {
    const res = await bounce("/probe", { method: "POST" }, true);
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
    });
  });

  it.each([
    ["accept", "application/json"],
    ["content-type", "application/json"],
  ])("a negotiated %s request keeps the JSON 401 shape", async (header, value) => {
    const res = await bounce("/probe", { method: "POST", headers: { [header]: value } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
    });
  });

  it.each([
    ["accept", "Application/JSON"],
    ["content-type", "Application/JSON"],
    ["accept", "APPLICATION/JSON; charset=UTF-8"],
    ["accept", "text/html, Application/Json"],
  ])("a mixed-case %s request keeps the JSON 401 shape", async (header, value) => {
    const res = await bounce("/probe", { method: "POST", headers: { [header]: value } });
    expect(res.status, `${header}: ${value}`).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
    });
  });

  it.each([
    ["accept", "application/jsonx"],
    ["accept", "APPLICATION/JSONX"],
    ["accept", 'text/html; note="application/json"'],
    ["content-type", "application/jsonx"],
  ])("a lookalike %s request stays on the HTML 303 path", async (header, value) => {
    const res = await bounce("/probe", { method: "POST", headers: { [header]: value } });
    expect(res.status, `${header}: ${value}`).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
  });

  it("a comma inside a quoted Accept parameter does not select JSON", async () => {
    const res = await bounce("/probe", {
      method: "POST",
      headers: { accept: 'text/html; note="a,b"' },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
  });

  it("a quoted comma plus a real JSON range still selects JSON", async () => {
    const res = await bounce("/probe", {
      method: "POST",
      headers: { accept: 'text/html; note="a,b", Application/JSON' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthenticated",
      recovery: "/auth/recover?next=%2Fevents",
    });
  });

  it("a native form POST redirects to recovery, never the write URL", async () => {
    const res = await bounce("/probe", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
  });

  it("a same-origin referer becomes the recovery destination", async () => {
    const res = await bounce("/probe", {
      method: "POST",
      headers: { referer: APP_URL + "/profile?edit=1" },
    });
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fprofile%3Fedit%3D1");
  });

  it.each(["https://hostile.example/profile", APP_URL + "//evil.example/"])(
    "a hostile or unsafe referer %s falls back instead of being carried",
    async (referer) => {
      const res = await bounce("/probe", { method: "POST", headers: { referer } });
      expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
    },
  );

  it("an origin-only referer (credential-URL page) is no history: members fall back to the profile", async () => {
    const res = await bounce("/members/123", {
      method: "POST",
      headers: { referer: APP_URL + "/" },
    });
    expect(res.headers.get("location")).toBe("/auth/recover?next=%2Fprofile");
  });

  it("member writes fall back to the profile, admin writes to their form page", async () => {
    const hostile = { method: "POST", headers: { referer: "https://hostile.example/x" } } as const;
    expect((await bounce("/members/123", hostile)).headers.get("location")).toBe(
      "/auth/recover?next=%2Fprofile",
    );
    expect((await bounce("/admin/events", hostile)).headers.get("location")).toBe(
      "/auth/recover?next=%2Fadmin%2Fevents%2Fnew",
    );
    expect((await bounce("/admin/events/abc/publish", hostile)).headers.get("location")).toBe(
      "/auth/recover?next=%2Fadmin%2Fevents%2Fabc",
    );
    expect((await bounce("/admin", hostile)).headers.get("location")).toBe(
      "/auth/recover?next=%2Fadmin",
    );
  });
});

describe("withExpiredWriteBanner", () => {
  const renderDocument = bannerPage(document);

  it("injects the one-shot banner on a full document and clears the notice", async () => {
    const res = await renderDocument("/page", {
      headers: { cookie: await signed("restored|/profile?edit=1") },
    });
    const html = await res.text();
    expect(html).toContain('role="status" tabindex="-1" data-testid="auth-error"');
    expect(html).toContain(
      "You signed in again. Your earlier changes were not saved. Review and submit them again.",
    );
    expect(html).not.toContain("/auth/recover");
    expect(html).not.toContain("Try signing in again");
    const banner = html.match(/<div[^>]*data-testid="auth-error"[^>]*>.*?<\/div>/s)?.[0];
    expect(banner).toBeDefined();
    expect(banner).not.toContain("<a ");
    expect(html).toContain("<main>");
    expect(cleared(res)).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("vary")).toBe("Cookie");
  });

  it.each(["pending|/profile", "restored|https://evil.example/", EXPIRED_WRITE_COOKIE + "=forged"])(
    "shows no banner for non-restored or hostile value %s",
    async (cookieValue) => {
      const cookie =
        cookieValue === EXPIRED_WRITE_COOKIE + "=forged" ? cookieValue : await signed(cookieValue);
      const res = await renderDocument("/page", { headers: { cookie } });
      expect(await res.text()).toBe(document);
      expect(res.headers.getSetCookie()).toEqual([]);
    },
  );

  it("leaves the notice pending for POSTs, non-200s, non-HTML, auth pages and fragments", async () => {
    const cookie = await signed("restored|/profile");
    const cases: Array<[string, Response]> = [
      ["POST", await renderDocument("/page", { method: "POST", headers: { cookie } })],
      ["non-200", await bannerPage(document, 404)("/page", { headers: { cookie } })],
      [
        "non-HTML",
        await bannerPage('{"ok":true}', 200, "application/json")("/page", { headers: { cookie } }),
      ],
      ["auth page", await renderDocument("/auth/login", { headers: { cookie } })],
      [
        "fragment",
        await bannerPage("<main>Fragment only</main>")("/page", { headers: { cookie } }),
      ],
    ];
    for (const [name, res] of cases) {
      expect(await res.text(), name).not.toContain("auth-error");
      expect(res.headers.getSetCookie(), name).toEqual([]);
    }
  });
});
