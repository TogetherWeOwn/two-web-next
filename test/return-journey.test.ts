import siteApp from "./helpers/site-app";
import { readReturnJourney } from "../src/kit-session";
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { safeNext } from "../src/join/service";
import {
  loginBounceResponse,
  takeLoginReturn,
  JOIN_RESULT_COOKIE,
  LOGIN_INTENDED_COOKIE,
  LOGIN_NEXT_COOKIE,
  joinResultCookie,
} from "../src/return-journey";

const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
  DISCORD_BOT_TOKEN: "fixture",
  SESSION_SECRET,
};

type Jar = Record<string, string>;
const jarFrom = (res: Response, into: Jar = {}): Jar => {
  for (const c of res.headers.getSetCookie()) {
    const [pair, ...attrs] = c.split(";");
    const eq = pair!.indexOf("=");
    const name = pair!.slice(0, eq);
    const value = pair!.slice(eq + 1);
    if (value === "" || attrs.some((a) => /max-age=0/i.test(a.trim()))) delete into[name];
    else into[name] = value;
  }
  return into;
};
const sendJar = (j: Jar) =>
  Object.entries(j)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
const setCookies = (res: Response) => res.headers.getSetCookie().join("\n");
const withJar = (j: Jar): { headers: Record<string, string> } =>
  sendJar(j) ? { headers: { cookie: sendJar(j) } } : { headers: {} };

const remember = async (query: string, jar: Jar = {}) => {
  const res = await siteApp.request(`/auth/discord${query}`, withJar(jar), env);
  expect(res.status).toBe(302);
  expect(new URL(res.headers.get("location")!).origin).toBe("https://discord.com");
  return { res, jar: jarFrom(res, { ...jar }) };
};
const consume = (jar: Jar) =>
  takeLoginReturn(new Request(env.APP_URL, withJar(jar)), SESSION_SECRET);
const loginBounce = (path: string, init?: RequestInit) => {
  const request = new Request(new URL(path, env.APP_URL), init);
  return loginBounceResponse(request, new URL(request.url).pathname, env);
};

describe("guarded next allowlist (login/join/event-CTA returns)", () => {
  it.each([
    "/events",
    "/events?view=calendar&month=2099-11",
    "/events/past?page=3",
    "/e/sunday-squad-01",
    "/join",
    "/profile",
  ])("a CTA destination %s survives the guard unchanged", (next) => {
    expect(safeNext(next)).toBe(next);
  });

  it.each([
    ["absolute URL", "https://evil.test/"],
    ["protocol-relative", "//evil.test/x"],
    ["backslash", "/\\evil.test"],
    ["scheme", "javascript:alert(1)"],
    ["bare relative", "events"],
    ["whitespace only", "   "],
    ["empty", ""],
  ])("a hostile %s next leaves no trace", (_label, next) => {
    expect(safeNext(next)).toBeNull();
  });

  it.each([null, undefined, 42, ["/events"], { next: "/events" }])(
    "non-string input %j leaves no trace",
    (next) => {
      expect(safeNext(next)).toBeNull();
    },
  );
});

describe("safeNext control-byte rejection (Location-header safety)", () => {
  it.each(["%00", "%01", "%1F", "%7F"])("percent-encoded control %s is rejected", (encoded) => {
    expect(safeNext(`/events${decodeURIComponent(encoded)}`)).toBeNull();
  });

  it.each([
    ["vertical tab", String.fromCharCode(11)],
    ["form feed", String.fromCharCode(12)],
  ])("a %s inside the path is rejected", (_label, ch) => {
    expect(safeNext(`/events${ch}x`)).toBeNull();
  });

  it("a control byte in the query is rejected too", () => {
    expect(safeNext(`/events?q=a${String.fromCharCode(0)}b`)).toBeNull();
  });
});

describe("return destination byte bound (multibyte next)", () => {
  // The bound counts UTF-8 bytes, not UTF-16 units: the cookie serializer
  // percent-encodes every byte of a multibyte character, so a CJK character
  // costs 9 cookie characters and 512 of them would serialize past the
  // browser's 4096-byte per-cookie cap (silently dropped).
  const CJK = "\u4e2d";
  const EMOJI = "\u{1f600}";
  const COOKIE_CAP_BYTES = 4096;
  const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
  const CJK_AT_BOUND = `/${CJK.repeat(170)}a`;
  const CJK_JUST_OVER = `${CJK_AT_BOUND}a`;
  const CJK_512_UNITS = `/${CJK.repeat(511)}`;
  const EMOJI_512_UNITS = `/${EMOJI.repeat(255)}a`;

  it("accepts a multibyte destination at exactly 512 UTF-8 bytes", () => {
    expect(utf8Bytes(CJK_AT_BOUND)).toBe(512);
    expect(safeNext(CJK_AT_BOUND)).toBe(CJK_AT_BOUND);
  });

  it.each([
    ["513 bytes (just over)", CJK_JUST_OVER, 513],
    ["512 CJK units", CJK_512_UNITS, 1534],
    ["512 emoji units", EMOJI_512_UNITS, 1022],
  ])("rejects a multibyte destination of %s", (_label, next, bytes) => {
    expect(next.length).toBeLessThanOrEqual(512);
    expect(utf8Bytes(next)).toBe(bytes);
    expect(safeNext(next)).toBeNull();
  });

  it("an over-bound multibyte next sets no live cookie and consumes as default", async () => {
    const start = await remember(`?next=${encodeURIComponent(CJK_512_UNITS)}`);
    expect(start.jar[LOGIN_NEXT_COOKIE]).toBeUndefined();
    const cb = await consume(start.jar);
    expect(cb.returnTo).toBeNull();
  });

  it("a multibyte next at the bound rides intact in a cookie under the cap", async () => {
    const start = await remember(`?next=${encodeURIComponent(CJK_AT_BOUND)}`);
    const pair = start.res.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${LOGIN_NEXT_COOKIE}=`))
      ?.split(";")[0];
    expect(pair).toBeTruthy();
    expect(utf8Bytes(pair!)).toBeLessThanOrEqual(COOKIE_CAP_BYTES);
    const cb = await consume(start.jar);
    expect(cb.returnTo).toBe(CJK_AT_BOUND);
  });

  it("a signed over-bound multibyte next falls back to the default at consume time", async () => {
    const signed = (
      await serializeSigned(LOGIN_NEXT_COOKIE, CJK_512_UNITS, SESSION_SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
    const cb = await consume({ [LOGIN_NEXT_COOKIE]: signed.slice(LOGIN_NEXT_COOKIE.length + 1) });
    expect(cb.returnTo).toBeNull();
    expect(cb.cookies.join("\n")).toContain(`${LOGIN_NEXT_COOKIE}=; Max-Age=0`);
  });
});

describe("login start (explicit ?next= rides OAuth)", () => {
  it("a safe event return rides and consumes exactly once", async () => {
    const start = await remember("?next=%2Fe%2Fsunday-squad-01");
    expect(start.jar[LOGIN_NEXT_COOKIE]).toBeTruthy();
    const cb = await consume(start.jar);
    expect(cb.returnTo).toBe("/e/sunday-squad-01");
    const cleared = cb.cookies.join("\n");
    expect(cleared).toContain(`${LOGIN_NEXT_COOKIE}=; Max-Age=0`);
    expect(cleared).toContain(`${LOGIN_INTENDED_COOKIE}=; Max-Age=0`);
  });

  it.each([
    ["absolute URL", "?next=https%3A%2F%2Fevil.test"],
    ["protocol-relative", "?next=%2F%2Fevil.test%2Fx"],
    ["backslash", "?next=%5C%5Cevil.test"],
    ["scheme", "?next=javascript%3Aalert(1)"],
    ["NUL control", "?next=%2Fevents%00"],
    ["DEL control", "?next=%2Fevents%7F"],
    ["empty", "?next="],
    ["missing", ""],
  ])("a hostile %s next leaves no live cookie", async (_label, query) => {
    const start = await remember(query);
    expect(start.jar[LOGIN_NEXT_COOKIE]).toBeUndefined();
    const cb = await consume(start.jar);
    expect(cb.returnTo).toBeNull();
  });

  it("a restarted login without next forgets the abandoned explicit next", async () => {
    const first = await remember("?next=%2Fevents");
    expect(first.jar[LOGIN_NEXT_COOKIE]).toBeTruthy();
    const fresh = await remember("", first.jar);
    const browser = jarFrom(fresh.res, first.jar);
    expect(browser[LOGIN_NEXT_COOKIE]).toBeUndefined();
    expect(setCookies(fresh.res)).toContain(`${LOGIN_NEXT_COOKIE}=; Max-Age=0`);
  });
});

describe("takeLoginReturn (explicit next, then intended, then default)", () => {
  it("an explicit next beats the recorded intended page, which is still cleared", async () => {
    const bounce = await loginBounce("/bounce?from=card");
    const jar = jarFrom(bounce);
    expect(jar[LOGIN_INTENDED_COOKIE]).toBeTruthy();
    const start = await remember("?next=%2Fe%2Ftwo", jar);
    const cb = await consume({ ...jar, ...start.jar });
    expect(cb.returnTo).toBe("/e/two");
    expect(cb.cookies.join("\n")).toContain(`${LOGIN_INTENDED_COOKIE}=; Max-Age=0`);
  });

  it("falls back to the recorded intended page when no explicit next exists", async () => {
    const gated = await loginBounce("/bounce?from=card");
    const cb = await consume(jarFrom(gated));
    expect(cb.returnTo).toBe("/bounce?from=card");
  });

  it("answers the default landing when neither cookie exists", async () => {
    const cb = await consume({});
    expect(cb.returnTo).toBeNull();
  });

  it("rejects a signed-but-hostile explicit next and falls back to intended", async () => {
    const bounce = await loginBounce("/bounce?from=card");
    const jar = jarFrom(bounce);
    const forged = (
      await serializeSigned(LOGIN_NEXT_COOKIE, "https://evil.test/", SESSION_SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
    const cb = await consume({
      ...jar,
      [LOGIN_NEXT_COOKIE]: forged.slice(LOGIN_NEXT_COOKIE.length + 1),
    });
    expect(cb.returnTo).toBe("/bounce?from=card");
  });

  it("ignores an unsigned explicit cookie entirely", async () => {
    const cb = await consume({ [LOGIN_NEXT_COOKIE]: "%2Fprofile" });
    expect(cb.returnTo).toBeNull();
  });
});

describe("loginBounceResponse (auth-gate records the intended page)", () => {
  it("a guest GET records pathname plus search and enters OAuth", async () => {
    const bounce = await loginBounce("/bounce?from=card");
    expect(bounce.status).toBe(302);
    expect(bounce.headers.get("cache-control")).toBe("no-store, private");
    expect(bounce.headers.get("vary")).toBe("Cookie");
    expect(bounce.headers.get("location")).toBe("/auth/discord");
    expect(jarFrom(bounce)[LOGIN_INTENDED_COOKIE]).toBeTruthy();
  });

  it("a HEAD bounce records the page the same way", async () => {
    const bounce = await loginBounce("/bounce?from=card", { method: "HEAD" });
    expect(bounce.status).toBe(302);
    expect(bounce.headers.get("cache-control")).toBe("no-store, private");
    expect(bounce.headers.get("vary")).toBe("Cookie");
    expect(bounce.headers.get("location")).toBe("/auth/discord");
    expect(jarFrom(bounce)[LOGIN_INTENDED_COOKIE]).toBeTruthy();
  });

  it("a POST bounce records nothing and goes to write recovery", async () => {
    const bounce = await loginBounce("/bounce", { method: "POST" });
    expect(bounce.status).toBe(303);
    expect(bounce.headers.get("location")).toBe("/auth/recover?next=%2Fevents");
    expect(setCookies(bounce)).not.toContain(LOGIN_INTENDED_COOKIE);
  });

  it("an oversized page forgets a stale intended cookie from an abandoned journey", async () => {
    const first = await loginBounce("/bounce?from=card");
    const jar = jarFrom(first);
    expect(jar[LOGIN_INTENDED_COOKIE]).toBeTruthy();
    const oversized = await loginBounce(`/bounce?x=${"a".repeat(8192)}`, withJar(jar));
    expect(oversized.status).toBe(302);
    expect(oversized.headers.get("location")).toBe("/auth/discord");
    expect(setCookies(oversized)).toContain(`${LOGIN_INTENDED_COOKIE}=; Max-Age=0`);
    const browser = jarFrom(oversized, jar);
    expect(browser[LOGIN_INTENDED_COOKIE]).toBeUndefined();
    const cb = await consume(browser);
    expect(cb.returnTo).toBeNull();
  });
});

describe("join_result flash (join/event-CTA landing confirmation)", () => {
  // Disable the widget probe so the real join page stays offline.
  const joinEnv = { ...env, DISCORD_GUILD_ID: "" };
  const record = async (result: "added" | "already_member") => {
    const cookie = await joinResultCookie(result, SESSION_SECRET);
    return jarFrom(new Response(null, { headers: { "set-cookie": cookie } }));
  };

  it.each(["added", "already_member"] as const)(
    "records %s and consumes it exactly once",
    async (result) => {
      const jar = await record(result);
      expect(jar[JOIN_RESULT_COOKIE]).toBeTruthy();
      const page = new Request(new URL("/join", env.APP_URL), withJar(jar));
      expect((await readReturnJourney(page, SESSION_SECRET)).joinResult).toBe(result);
      const first = await siteApp.request(page, {}, joinEnv);
      expect(first.status).toBe(200);
      expect(await first.text()).toContain('data-testid="join-result"');
      const cleared = first.headers
        .getSetCookie()
        .find((line) => line.startsWith(`${JOIN_RESULT_COOKIE}=;`));
      expect(cleared).toMatch(/; Max-Age=0(?:;|$)/i);
      const second = await siteApp.request("/join", withJar(jarFrom(first, jar)), joinEnv);
      expect(second.status).toBe(200);
      expect(await second.text()).not.toContain('data-testid="join-result"');
    },
  );

  it("a HEAD read leaves the flash pending for the visible GET", async () => {
    const jar = await record("already_member");
    const pending = jar[JOIN_RESULT_COOKIE];
    const head = await siteApp.request("/join", { method: "HEAD", ...withJar(jar) }, joinEnv);
    expect(head.status).toBe(200);
    expect(setCookies(head)).not.toContain(`${JOIN_RESULT_COOKIE}=; Max-Age=0`);
    expect(jarFrom(head, jar)[JOIN_RESULT_COOKIE]).toBe(pending);
    const first = await siteApp.request("/join", withJar(jar), joinEnv);
    expect(await first.text()).toContain('data-testid="reinvite-link"');
  });

  it("a non-GET request reads nothing and leaves the flash pending", async () => {
    const jar = await record("added");
    const pending = jar[JOIN_RESULT_COOKIE];
    const request = new Request(new URL("/join", env.APP_URL), { method: "POST", ...withJar(jar) });
    expect((await readReturnJourney(request, SESSION_SECRET)).joinResult).toBeNull();
    const post = await siteApp.request(request, {}, joinEnv);
    expect(setCookies(post)).not.toContain(`${JOIN_RESULT_COOKIE}=; Max-Age=0`);
    expect(jarFrom(post, jar)[JOIN_RESULT_COOKIE]).toBe(pending);
  });

  it("a forged unsigned value reads as nothing", async () => {
    const request = new Request(env.APP_URL, {
      headers: { cookie: `${JOIN_RESULT_COOKIE}=already_member` },
    });
    expect((await readReturnJourney(request, SESSION_SECRET)).joinResult).toBeNull();
  });

  it("a signed-but-unknown value reads as nothing", async () => {
    const signed = (
      await serializeSigned(JOIN_RESULT_COOKIE, "denied", SESSION_SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
    const request = new Request(env.APP_URL, { headers: { cookie: signed } });
    expect((await readReturnJourney(request, SESSION_SECRET)).joinResult).toBeNull();
  });
});
