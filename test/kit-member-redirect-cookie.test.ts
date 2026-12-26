import { expect, it } from "vitest";
import { readSignedCookie } from "../src/http/signed-cookie";
import { JOURNEY_TTL_SECONDS, LOGIN_INTENDED_COOKIE } from "../src/return-journey";
import { env, SUBJECT } from "./helpers/member-data";
import site from "./helpers/site-app";

it.each(["/profile", "/members", "/members/" + SUBJECT.userId, "/leaderboards/members"])(
  "preserves and clears the guest destination on %s",
  async (path) => {
    const visit = async (target: string, cookie?: string) => {
      const response = await site.request(
        target,
        { headers: { accept: "text/html", ...(cookie && { cookie }) } },
        env,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/auth/discord");
      const intended = response.headers
        .getSetCookie()
        .find((line) => line.startsWith(LOGIN_INTENDED_COOKIE + "="));
      expect(intended).toBeDefined();
      expect(intended).toMatch(/; Path=\//i);
      expect(intended).toMatch(/; HttpOnly/i);
      expect(intended).toMatch(/; Secure/i);
      expect(intended).toMatch(/; SameSite=Lax/i);
      return intended!;
    };
    const target = path + "?q=games%20night%26teams";
    const fresh = await visit(target);
    expect(fresh).toContain("Max-Age=" + JOURNEY_TTL_SECONDS);
    const cookie = fresh.split(";")[0]!;
    const request = new Request(env.APP_URL, { headers: { cookie } });
    expect(await readSignedCookie(request, LOGIN_INTENDED_COOKIE, env.SESSION_SECRET)).toBe(target);
    const cleared = await visit(path + "?q=" + "a".repeat(2200), cookie);
    expect(cleared).toMatch(/Max-Age=0\b/);
    expect(cleared).toContain(LOGIN_INTENDED_COOKIE + "=;");
  },
);
