// route-inventory: POST /admin/events
// route-inventory: POST /admin/events/:key/publish
import { describe, expect, it } from "vitest";
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { adminApp } from "./helpers/admin-app";
import type { Env } from "../src/env";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
} from "../src/sessions";

const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";

const baseEnv: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET,
};

async function cookieFor(
  store: SessionStore,
  row: { userId: string; username: string; moderator: boolean },
): Promise<string> {
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: row.userId,
    username: row.username,
    avatar: null,
    member: true,
    moderator: row.moderator,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const serialized = await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
  });
  return serialized.split(";")[0]!;
}

const MOD = { userId: "100000000000000111", username: "mod", moderator: true };
const PLEB = { userId: "100000000000000222", username: "pleb", moderator: false };

function form(body: Record<string, string>) {
  return {
    method: "POST" as const,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  };
}

describe("admin write admission (guard bypass kill)", () => {
  it("non-moderator POST stays 403 on the write path, never reaching the store", async () => {
    const store = createMemorySessionStore();
    const app = adminApp(store);
    const cookie = await cookieFor(store, PLEB);

    for (const [path, body] of [
      ["/events", { title: "x" }],
      ["/events/abc", { title: "x" }],
      ["/events/abc/publish", {}],
      ["/events/abc/cancel", {}],
    ] as const) {
      const machine = path === "/events" || path.endsWith("/publish") || path.endsWith("/cancel");
      const res = await app.request(
        path,
        { ...form(body), headers: { cookie, accept: machine ? "application/json" : "text/html" } },
        baseEnv,
      );
      expect(res.status, `POST ${path}`).toBe(403);
      const text = await res.text();
      if (machine) {
        expect(JSON.parse(text), `POST ${path}`).toMatchObject({ error: "forbidden" });
      } else {
        expect(text, `POST ${path}`).toContain("You do not have access to this");
      }
    }
  });

  it("moderator POST without a database fails closed to 503 past the gate", async () => {
    const store = createMemorySessionStore();
    const app = adminApp(store);
    const cookie = await cookieFor(store, MOD);

    const res = await app.request(
      "/events",
      { ...form({ title: "x" }), headers: { cookie } },
      baseEnv,
    );
    expect(res.status).toBe(503);
  });
});
