// The Fetch callback keeps two Hono behaviors that a bare Response would lose:
// a non-Latin-1 return destination is encoded like Hono's redirect, and a
// failure after admission keeps the cookies already written for the caller.
import { afterEach, expect, it, vi } from "vitest";
import { startDiscordLogin } from "../src/auth/discord-login";
import { completeDiscordLogin } from "../src/auth/routes";
import { STATE_COOKIE } from "../src/auth/state";
import type { Env } from "../src/env";
import { createMemorySessionStore } from "../src/sessions";
import { knownRoster } from "./helpers/known-roster";

const USER_ID = "420000000000000042";
const env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
  ROSTER_STORE: knownRoster,
} as Env;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function callback(next: string, store = createMemorySessionStore(), headers?: Headers) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth2/token"))
        return Response.json({ access_token: "user-access-token-sentinel" });
      if (url.endsWith("/users/@me"))
        return Response.json({ id: USER_ID, username: "member", global_name: null, avatar: null });
      if (init?.method === "PUT") return new Response(null, { status: 201 });
      return Response.json({ roles: [], joined_at: "2024-01-01T00:00:00Z" });
    }),
  );
  const storeFor = async () => store;
  const start = await startDiscordLogin(
    new Request(`${env.APP_URL}/auth/discord?next=${encodeURIComponent(next)}`),
    env,
    storeFor,
  );
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const cookie = start.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const request = new Request(`${env.APP_URL}/auth/discord/callback?code=c&state=${state}`, {
    headers: { cookie },
  });
  return completeDiscordLogin(request, env, storeFor, "req-1", headers);
}

it("encodes a non-Latin-1 return destination like Hono's redirect", async () => {
  // Hono keeps Latin-1 text and encodes only characters above U+00FF.
  const response = await callback("/e/東京-café");
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(encodeURI("/e/東京-café"));
});

it("leaves the cookies written before a thrown failure on the caller's headers", async () => {
  const store = createMemorySessionStore();
  const outage = new Error("session store down");
  store.create = store.replace = async () => {
    throw outage;
  };
  const headers = new Headers();
  await expect(callback("/profile", store, headers)).rejects.toBe(outage);
  expect(headers.getSetCookie()).toContain(
    `${STATE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
});
