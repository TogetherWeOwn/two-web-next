import { expect, it } from "vitest";
import { readSignedSessionToken } from "../src/http/session";
import { QA_HEADER, STAGING_APP_URL } from "../src/qa";
import { hashToken } from "../src/sessions";
import { mergeCookies, recoveryFixture } from "./fixtures/session-recovery";
import site from "./helpers/site-app";
import { env } from "./helpers/member-data";

it.each([undefined, "true", "false"])(
  "serves session status and enforces the QA staging boundary with %s",
  async (flag) => {
    const credential = "synthetic-qa-proof".repeat(2);
    const bindings = { ...env, KIT_ROUTE_AUTH: flag, QA_AUTH_TOKEN: credential };
    const owner = flag === "false" ? null : "kit";
    for (const method of ["GET", "HEAD"]) {
      const status = await site.request("/auth/status", { method }, bindings);
      expect(status.status).toBe(200);
      expect(status.headers.get("x-two-renderer")).toBe(owner);
      if (method === "HEAD") expect(await status.text()).toBe("");
      else expect(await status.json()).toEqual({ authenticated: false });
    }
    const response = await site.request(
      "/auth/qa/qa-moderator",
      {
        method: "POST",
        headers: { origin: env.APP_URL, [QA_HEADER]: credential },
        body: "x".repeat(4097),
      },
      bindings,
    );
    expect(response.status).toBe(404);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("x-two-renderer")).toBe(owner);
  },
);

it.each([undefined, "false"])(
  "preserves the two logout scopes and status probe on encoded addresses with KIT_ROUTE_AUTH=%s",
  async (flag) => {
    const f = recoveryFixture();
    const bindings = { ...f.env, KIT_ROUTE_AUTH: flag };
    const owner = flag === "false" ? null : "kit";
    const first = await f.login();
    const second = await f.login();
    const sibling = await f.login();
    const signOut = (path: string, cookie: string, origin = f.env.APP_URL) =>
      site.request(path, { method: "POST", headers: { origin, cookie } }, bindings);

    const blocked = await signOut("/lo%67out", first.cookie, "https://other.example.test");
    expect(blocked.status).toBe(403);
    expect(blocked.headers.getSetCookie()).toEqual([]);
    expect(await f.sessions.get(first.tokenHash)).toBeTruthy();

    for (const [path, session] of [
      ["/lo%67out", first],
      ["/logout/every%77here", second],
    ] as const) {
      expect(await f.sessions.get(sibling.tokenHash)).toBeTruthy();
      const response = await signOut(path, session.cookie);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/");
      expect(response.headers.get("x-two-renderer")).toBe(owner);
      expect(response.headers.getSetCookie().map((line) => line.split("; Path=")[0])).toEqual([
        "__Host-two_session=; Max-Age=0",
        "__Host-two_session_status=; Max-Age=0",
        "__Host-two_expired_write=; Max-Age=0",
      ]);
      expect(await f.sessions.get(session.tokenHash)).toBeNull();
      const status = await site.request(
        "/auth/%73tatus",
        { headers: { cookie: session.cookie } },
        bindings,
      );
      expect(status.headers.get("x-two-renderer")).toBe(owner);
      expect(await status.json()).toEqual({ authenticated: false });
    }
    expect(await f.sessions.get(sibling.tokenHash)).toBeNull();
  },
);

it.each([undefined, "false"])(
  "consumes encoded sign-in and Join callbacks once with KIT_ROUTE_AUTH=%s",
  async (flag) => {
    const f = recoveryFixture();
    const bindings = { ...f.env, KIT_ROUTE_AUTH: flag };
    const owner = flag === "false" ? null : "kit";
    const redirect = await site.request(
      "/auth/%64iscord/redirect?next=%2Frules",
      { method: "HEAD" },
      bindings,
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/auth/discord?next=%2Frules");
    expect(redirect.headers.get("x-two-renderer")).toBe(owner);
    expect(await redirect.text()).toBe("");

    for (const [flow, start, callback] of [
      ["auth", "/auth/dis%63ord", "/auth/discord/call%62ack"],
      ["join", "/join/%64iscord", "/join/call%62ack"],
    ] as const) {
      const response = await site.request(start, {}, bindings);
      expect(response.status).toBe(302);
      expect(response.headers.get("x-two-renderer")).toBe(owner);
      const state = new URL(response.headers.get("location")!).searchParams.get("state")!;
      const cookie = mergeCookies("", response);
      const denied = await site.request(
        callback + "?error=access_denied&state=" + state,
        { headers: { cookie } },
        bindings,
      );
      expect(denied.headers.get("x-two-renderer")).toBe(owner);
      expect(denied.headers.getSetCookie().some((line) => line.includes("Max-Age=0"))).toBe(true);
      expect(await f.sessions.journeys.consume(await hashToken(state), flow)).toBe(false);
      if (flow === "auth") {
        expect(denied.status).toBe(302);
        expect(denied.headers.get("location")).toBe("/?n=signin_denied");
      } else {
        expect(denied.status).toBe(200);
        expect(await denied.text()).toContain("Join cancelled");
      }
    }
  },
);

it.each([undefined, "false"])(
  "admits only a once-decoded staging QA identity with KIT_ROUTE_AUTH=%s",
  async (flag) => {
    const credential = "synthetic-qa-proof".repeat(2);
    const f = recoveryFixture(STAGING_APP_URL, { QA_AUTH_TOKEN: credential });
    const bindings = { ...f.env, KIT_ROUTE_AUTH: flag };
    const owner = flag === "false" ? null : "kit";
    const login = (path: string) =>
      site.request(
        path,
        { method: "POST", headers: { origin: STAGING_APP_URL, [QA_HEADER]: credential } },
        bindings,
      );
    for (const path of [
      "/auth/qa/qa%252Dmember",
      "/auth/qa/qa%2Fmember",
      "/auth/qa/__data.json",
      "/auth/qa/%E0%A4%A",
    ]) {
      const refused = await login(path);
      expect(refused.status, path).toBe(404);
      expect(refused.headers.get("x-two-renderer"), path).toBe(owner);
      expect(refused.headers.getSetCookie(), path).toEqual([]);
    }
    const admitted = await login("/auth/%71a/qa%2Dmember");
    expect(admitted.status).toBe(204);
    expect(admitted.headers.get("x-two-renderer")).toBe(owner);
    expect(admitted.headers.getSetCookie()).toHaveLength(2);
    const status = await site.request(
      "/auth/%73tatus",
      { headers: { cookie: mergeCookies("", admitted) } },
      bindings,
    );
    expect(await status.json()).toEqual({ authenticated: true });
  },
);

it.each([undefined, "false"])(
  "distinguishes a missing QA status cookie from a failed session write with KIT_ROUTE_AUTH=%s",
  async (flag) => {
    const credential = "synthetic-qa-proof".repeat(2);
    const f = recoveryFixture(STAGING_APP_URL, { QA_AUTH_TOKEN: credential });
    const login = () =>
      site.request(
        "/auth/%71a/qa%2Dmember",
        { method: "POST", headers: { origin: STAGING_APP_URL, [QA_HEADER]: credential } },
        { ...f.env, KIT_ROUTE_AUTH: flag },
      );
    const owner = flag === "false" ? null : "kit";

    f.sessions.statusHash = async () => null;
    const saved = await login();
    expect(saved.status).toBe(204);
    expect(saved.headers.get("x-two-renderer")).toBe(owner);
    expect(saved.headers.getSetCookie()).toHaveLength(1);
    const request = new Request(STAGING_APP_URL, { headers: { cookie: mergeCookies("", saved) } });
    const token = await readSignedSessionToken(request, f.env.SESSION_SECRET);
    expect(token).toBeTruthy();
    expect(await f.sessions.get(await hashToken(token!))).toMatchObject({
      userId: "900000000000001396",
    });

    f.sessions.create = async () => {
      throw Object.assign(new Error("session store offline"), { code: "ECONNREFUSED" });
    };
    const failed = await login();
    expect(failed.status).toBe(503);
    expect(failed.headers.get("x-two-renderer")).toBe(owner);
    expect(failed.headers.getSetCookie()).toEqual([]);
  },
);

it("keeps credential handling on the original callback address for data misses", async () => {
  for (const [suffix, policy] of [
    ["", "strict-origin-when-cross-origin"],
    ["?state=unused", "strict-origin"],
  ] as const) {
    const response = await site.request("/auth/discord/callback/__data.json" + suffix, {}, env);
    expect(response.status).toBe(404);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.get("referrer-policy")).toBe(policy);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
});
