import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { protectedSession } from "./helpers/protected-session";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
  type DbSessionRow,
  type SessionStore,
} from "../src/sessions";

const COOKIE_NAME = "__Host-two_session";
const env: Env = {
  APP_URL: "https://app.example.test",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
};
const MEMBER: DbSessionRow = {
  userId: "100000000000000001",
  username: "window-member",
  avatar: null,
  member: true,
  moderator: false,
};
const MODERATOR: DbSessionRow = { ...MEMBER, userId: "100000000000000002", moderator: true };

async function sessionFor(store: SessionStore, viewer: DbSessionRow) {
  const token = newSessionToken();
  const tokenHash = await hashToken(token);
  await store.create({
    ...viewer,
    tokenHash,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
  });
  const signed = await serializeSigned(COOKIE_NAME, token, env.SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_SECONDS,
  });
  return { tokenHash, cookie: signed.split(";")[0]! };
}

async function rotateDuringHandler(store: SessionStore, oldHash: string, viewer: DbSessionRow) {
  const replacement = newSessionToken();
  await store.rotate(oldHash, {
    ...viewer,
    tokenHash: await hashToken(replacement),
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
  });
}

function sessionCookies(response: Response) {
  return response.headers.getSetCookie().filter((cookie) => cookie.startsWith(`${COOKIE_NAME}=`));
}

function bearerOf(pair: string): string {
  const signed = decodeURIComponent(pair.slice(pair.indexOf("=") + 1).split(";")[0]!);
  return signed.slice(0, signed.lastIndexOf("."));
}

function storeWithRotationLog(real: SessionStore, rotations: string[]): SessionStore {
  const rawRotate = real.rotate.bind(real);
  return {
    ...real,
    rotate: async (oldHash, replacement) => {
      rotations.push(replacement.tokenHash);
      return rawRotate(oldHash, replacement);
    },
  };
}

function profileApp(store: SessionStore, rotations?: string[]) {
  return protectedSession("member", store, async (id) => {
    if (rotations) await rotateDuringHandler(store, rotations.at(-1)!, MEMBER);
    return `<p>${id}</p>`;
  });
}

function adminApp(store: SessionStore, rotations?: string[]) {
  return protectedSession("moderator", store, async (id, path) => {
    if (path === "/admin/missing") return new Response("Not found", { status: 404 });
    if (path === "/admin/redirect")
      return new Response("Redirecting", { status: 302, headers: { location: "/admin" } });
    if (rotations) await rotateDuringHandler(store, rotations.at(-1)!, MODERATOR);
    return `<p>${id}</p>`;
  });
}

describe("renewed session cookies follow the live bearer", () => {
  it("does not send a profile cookie after another request rotates its bearer", async () => {
    const real = createMemorySessionStore();
    const { cookie, tokenHash } = await sessionFor(real, MEMBER);
    const rotations: string[] = [];
    const store = storeWithRotationLog(real, rotations);

    const response = await profileApp(store, rotations).request(
      "/profile",
      { headers: { cookie } },
      env,
    );

    expect(response.status).toBe(200);
    expect(rotations, "the view and the other tab each rotate once").toHaveLength(2);
    const successorHash = rotations[0]!;
    expect(await real.statusHash(successorHash)).toBeNull();
    expect(await real.get(successorHash)).toEqual(MEMBER);
    expect(await real.get(tokenHash), "the grandparent is pruned on the next win").toBeNull();
    expect(sessionCookies(response)).toHaveLength(0);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it("does not send an admin cookie after another request rotates its bearer", async () => {
    const real = createMemorySessionStore();
    const { cookie, tokenHash } = await sessionFor(real, MODERATOR);
    const rotations: string[] = [];
    const store = storeWithRotationLog(real, rotations);

    const response = await adminApp(store, rotations).request(
      "/admin",
      { headers: { cookie } },
      env,
    );

    expect(response.status).toBe(200);
    expect(rotations, "the view and the other tab each rotate once").toHaveLength(2);
    const successorHash = rotations[0]!;
    expect(await real.statusHash(successorHash)).toBeNull();
    expect(await real.get(successorHash)).toEqual(MODERATOR);
    expect(await real.get(tokenHash), "the grandparent is pruned on the next win").toBeNull();
    expect(sessionCookies(response)).toHaveLength(0);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it("refreshes the moderator cookie on an authorized rendered 404", async () => {
    const store = createMemorySessionStore();
    const { cookie, tokenHash } = await sessionFor(store, MODERATOR);

    const response = await adminApp(store).request("/admin/missing", { headers: { cookie } }, env);

    expect(response.status).toBe(404);
    const refreshed = sessionCookies(response);
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]?.split(";")[0], "the 404 must carry a fresh bearer").not.toBe(cookie);
    expect(await store.get(await hashToken(bearerOf(refreshed[0]!)))).toEqual(MODERATOR);
    expect(await store.statusHash(tokenHash)).toBeNull();
  });

  it("delivers the fresh bearer on a downstream redirect instead of stranding the moderator", async () => {
    const store = createMemorySessionStore();
    const { cookie, tokenHash } = await sessionFor(store, MODERATOR);

    const response = await adminApp(store).request("/admin/redirect", { headers: { cookie } }, env);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/admin");
    const refreshed = sessionCookies(response);
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]?.split(";")[0], "the redirect must carry a fresh bearer").not.toBe(cookie);
    expect(await store.get(await hashToken(bearerOf(refreshed[0]!)))).toEqual(MODERATOR);
    expect(await store.statusHash(tokenHash)).toBeNull();
  });
});
