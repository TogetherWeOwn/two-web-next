import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import type { AccessEntry } from "../../src/access-log";
import { kitSessionBridge, type KitLocals } from "../../src/kit-session";
import { dispatchHookRequest } from "../../src/route-ownership";
import { resolveKitProfile } from "../../src/profiles/kit";
import { createMemoryProfileStore } from "../../src/profiles/store";
import { createMemorySessionStore, hashToken, newSessionToken } from "../../src/sessions";
import { installSitePageRenderer } from "../../src/site-page";

installSitePageRenderer(async (page) => `<!doctype html>${JSON.stringify(page)}`);

const subject = "100000000000000101";
const viewer = "100000000000000102";
const secret = "keyed-profile-worker-fixture-secret-32-bytes";
const app = new Hono();
app.get("/fixture/:mode", async (c) => {
  const mode = c.req.param("mode");
  const sessions = createMemorySessionStore();
  const store = createMemoryProfileStore([
    {
      id: subject,
      username: "workerd-profile-sensitive",
      avatar: null,
      bio: "workerd-bio-sensitive",
      games: ["Chess"],
      timezone: "UTC",
    },
  ]);
  if (mode === "invalid")
    store.rows.set(subject, { ...store.rows.get(subject)!, id: "invalid-owner" });
  const entries: AccessEntry[] = [];
  let cookie = "";
  if (mode !== "guest") {
    const token = newSessionToken();
    await sessions.create({
      tokenHash: await hashToken(token),
      userId: mode === "self" ? subject : viewer,
      username: "fixture-viewer",
      avatar: null,
      member: mode !== "non-member",
      moderator: mode === "moderator",
      expiresAt: new Date(Date.now() + 60_000),
    });
    cookie = (
      await serializeSigned("__Host-two_session", token, secret, {
        secure: true,
        httpOnly: true,
        path: "/",
        sameSite: "Lax",
      })
    ).split(";")[0]!;
  }
  const env = {
    APP_URL: "https://profile.test",
    SESSION_SECRET: secret,
    SESSION_STORE: sessions,
    DISCORD_CLIENT_ID: "fixture",
    DISCORD_CLIENT_SECRET: "fixture",
    DISCORD_GUILD_ID: "fixture",
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_INVITE_URL: "https://discord.gg/fixture",
  };
  const url = new URL(`/members/${subject}`, env.APP_URL);
  const response = await dispatchHookRequest(
    { request: new Request(url, { headers: { cookie } }), url, route: { id: "/members/[user]" } },
    {
      appUrl: env.APP_URL,
      sessionFor: kitSessionBridge(env),
      accessSink: async () => async (entry) => {
        if (mode === "audit-failure") throw new Error("fixture sink failure");
        entries.push(entry);
        return true;
      },
      resolveUnmatched: async () => {
        throw new Error("Expected a Kit profile request");
      },
      resolve: async ({ locals }) => {
        const outcome = await resolveKitProfile(
          { session: locals as KitLocals, requestedId: subject, joinResult: null },
          { store },
        );
        if (outcome.kind === "redirect") return c.redirect(outcome.location);
        if (outcome.kind === "forbidden") return c.body(null, 403);
        if (outcome.kind !== "ok") throw new Error("Unexpected profile result");
        return c.html(`<p>${outcome.member.bio}</p>`);
      },
    },
  );
  const copy = new Response(response.body, response);
  copy.headers.set("x-fixture-audit", JSON.stringify(entries));
  return copy;
});
export default app;
