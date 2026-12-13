// route-inventory: GET /auth/recover
// route-inventory: GET /auth/discord
// route-inventory: GET /auth/discord/callback
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPIRED_WRITE_COOKIE } from "../src/write-recovery";
import { fixtureDiscord, MEMBER, mergeCookies, recoveryFixture } from "./fixtures/session-recovery";

afterEach(() => vi.unstubAllGlobals());

const DEST = "/profile?edit=1";
const DEST_ENC = encodeURIComponent(DEST);
const INTENDED_COOKIE = "__Host-two_login_intended";
const BANNER = 'data-testid="auth-error"';

function stubAutoJoin(statuses: number[]) {
  let puts = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes(`/guilds/326474832151838730/members/${MEMBER}`) && init?.method === "PUT") {
      const status = statuses[Math.min(puts, statuses.length - 1)] ?? 204;
      puts++;
      return new Response(null, { status });
    }
    return fixtureDiscord(input, init);
  });
  return () => puts;
}

const payloadOf = (pair: string | undefined) =>
  pair === undefined
    ? undefined
    : decodeURIComponent(pair.slice(pair.indexOf("=") + 1).split(".")[0]!);

const pairOf = (jar: string, name: string) => jar.split("; ").find((c) => c.startsWith(name + "="));

const liveSetCookies = (res: Response, name: string) =>
  res.headers.getSetCookie().filter((c) => c.startsWith(name + "=") && !/Max-Age=0/i.test(c));

type Fixture = ReturnType<typeof recoveryFixture>;

async function recoveredJar(f: Fixture): Promise<string> {
  const dead = await f.login(new Date(0));
  const bounce = await f.request(`/members/${MEMBER}`, {
    method: "POST",
    headers: {
      cookie: dead.cookie,
      origin: f.env.APP_URL,
      referer: f.env.APP_URL + DEST,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "_method=PATCH&bio=Unsaved+secret+draft",
  });
  expect(bounce.status).toBe(303);
  let jar = mergeCookies("", bounce);
  const landing = await f.request(bounce.headers.get("location")!, {
    headers: { cookie: jar },
  });
  expect(landing.status).toBe(200);
  jar = mergeCookies(jar, landing);
  expect(payloadOf(pairOf(jar, EXPIRED_WRITE_COOKIE)!)).toBe(`pending|${DEST}`);
  expect(payloadOf(pairOf(jar, INTENDED_COOKIE)!)).toBe(DEST);
  return jar;
}

async function loginRound(f: Fixture, jar: string, startPath: string) {
  const start = await f.request(startPath, { headers: { cookie: jar } });
  expect(start.status).toBe(302);
  jar = mergeCookies(jar, start);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const callback = await f.request(`/auth/discord/callback?state=${state}&code=fixture`, {
    headers: { cookie: jar },
  });
  return { callback, jar: mergeCookies(jar, callback) };
}

async function follow(f: Fixture, jar: string, res: Response) {
  const page = await f.request(res.headers.get("location")!, { headers: { cookie: jar } });
  return { page, html: await page.text(), jar: mergeCookies(jar, page) };
}

describe("expired-write notice survives failed auto-join retries", () => {
  it.each([403, 429, 503])(
    "failed auto-join (PUT %i) re-sets the pending notice for the intended destination, and the join_failed page neither renders nor consumes it",
    async (putStatus) => {
      const puts = stubAutoJoin([putStatus]);
      const f = recoveryFixture();
      const jar0 = await recoveredJar(f);

      const { callback, jar } = await loginRound(f, jar0, `/auth/discord?next=${DEST_ENC}`);
      expect(puts()).toBe(1);
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe("/?n=join_failed");
      expect(pairOf(jar, "__Host-two_session")).toBeDefined();
      const intended = liveSetCookies(callback, INTENDED_COOKIE);
      expect(intended).toHaveLength(1);
      expect(payloadOf(intended[0]!.split(";")[0]!)).toBe(DEST);

      const notice = liveSetCookies(callback, EXPIRED_WRITE_COOKIE);
      expect(notice).toHaveLength(1);
      expect(notice[0]).toContain("HttpOnly");
      expect(notice[0]).toContain("Secure");
      expect(notice[0]).toContain("SameSite=Lax");
      expect(notice[0]).toContain("Max-Age=600");
      expect(payloadOf(notice[0]!.split(";")[0]!)).toBe(`pending|${DEST}`);
      expect(payloadOf(pairOf(jar, EXPIRED_WRITE_COOKIE)!)).toBe(`pending|${DEST}`);

      const landed = await follow(f, jar, callback);
      expect(landed.page.status).toBe(200);
      expect(landed.html).not.toContain(BANNER);
      expect(payloadOf(pairOf(landed.jar, EXPIRED_WRITE_COOKIE)!)).toBe(`pending|${DEST}`);
      expect(f.state.writes).toBe(0);
    },
  );

  it("retry to success after a failed auto-join renders the resubmit banner once on the intended page", async () => {
    const puts = stubAutoJoin([403, 204]);
    const f = recoveryFixture();
    let jar = await recoveredJar(f);

    const failed = await loginRound(f, jar, `/auth/discord?next=${DEST_ENC}`);
    expect(failed.callback.headers.get("location")).toBe("/?n=join_failed");
    jar = (await follow(f, failed.jar, failed.callback)).jar;

    const retried = await loginRound(f, jar, "/auth/discord");
    expect(puts()).toBe(2);
    expect(retried.callback.status).toBe(302);
    expect(retried.callback.headers.get("location")).toBe(DEST);
    jar = retried.jar;
    expect(payloadOf(pairOf(jar, EXPIRED_WRITE_COOKIE)!)).toBe(`restored|${DEST}`);

    const landed = await follow(f, jar, retried.callback);
    expect(landed.page.status).toBe(200);
    expect(landed.html.match(new RegExp(BANNER, "g"))).toHaveLength(1);
    const again = await f.request(DEST, { headers: { cookie: landed.jar } });
    expect(await again.text()).not.toContain(BANNER);
    expect(pairOf(landed.jar, EXPIRED_WRITE_COOKIE)).toBeUndefined();
    expect(f.state.writes).toBe(0);
  });

  it("control: without an expired write, the same fail-then-retry journey sets no notice and renders no banner", async () => {
    const puts = stubAutoJoin([403, 204]);
    const f = recoveryFixture();

    const failed = await loginRound(f, "", `/auth/discord?next=${DEST_ENC}`);
    expect(failed.callback.headers.get("location")).toBe("/?n=join_failed");
    expect(liveSetCookies(failed.callback, EXPIRED_WRITE_COOKIE)).toEqual([]);
    const mid = await follow(f, failed.jar, failed.callback);
    expect(mid.html).not.toContain(BANNER);

    const retried = await loginRound(f, mid.jar, "/auth/discord");
    expect(puts()).toBe(2);
    expect(retried.callback.headers.get("location")).toBe(DEST);
    expect(liveSetCookies(retried.callback, EXPIRED_WRITE_COOKIE)).toEqual([]);
    const landed = await follow(f, retried.jar, retried.callback);
    expect(landed.page.status).toBe(200);
    expect(landed.html).not.toContain(BANNER);
    expect(f.state.writes).toBe(0);
  });

  it("control: first-try success after recovery still renders the banner exactly once", async () => {
    const puts = stubAutoJoin([204]);
    const f = recoveryFixture();
    const jar0 = await recoveredJar(f);

    const { callback, jar } = await loginRound(f, jar0, `/auth/discord?next=${DEST_ENC}`);
    expect(puts()).toBe(1);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(DEST);
    expect(payloadOf(pairOf(jar, EXPIRED_WRITE_COOKIE)!)).toBe(`restored|${DEST}`);

    const landed = await follow(f, jar, callback);
    expect(landed.html.match(new RegExp(BANNER, "g"))).toHaveLength(1);
    const again = await f.request(DEST, { headers: { cookie: landed.jar } });
    expect(await again.text()).not.toContain(BANNER);
    expect(f.state.writes).toBe(0);
  });
});
