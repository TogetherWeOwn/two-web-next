import { serializeSigned } from "hono/utils/cookie";
import { registerEventRoutes as registerEndpoints } from "../../src/events/routes";
import type { App, Ctx, SessionReader } from "../../src/events/routes-shared";
import { SESSION_COOKIE } from "../../src/session-cookie";
import { createMemorySessionStore, hashToken, newSessionToken } from "../../src/sessions";
import { siteApp } from "./site-app";

function eventPage(read: SessionReader, fragment: SessionReader) {
  return async (c: Ctx) => {
    const url = new URL(c.req.url);
    const raw =
      url.origin === "http://localhost" && c.env.APP_URL
        ? new Request(new URL(url.pathname + url.search, c.env.APP_URL), c.req.raw)
        : c.req.raw;
    if ("SESSION_STORE" in c.env) return siteApp.fetch(raw, c.env);
    const session = await (c.req.header("x-two-island") ? fragment : read)(c);
    const store = createMemorySessionStore();
    const env = {
      ...c.env,
      SESSION_STORE: store,
      SESSION_SECRET: c.env.SESSION_SECRET ?? "test-session-secret-at-least-32-bytes-long",
    };
    if (!session) return siteApp.fetch(raw, env);
    const token = newSessionToken();
    await store.create({
      ...session,
      userId: session.id,
      tokenHash: await hashToken(token),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const request = new Request(raw);
    const cookie = await serializeSigned(SESSION_COOKIE, token, env.SESSION_SECRET, {
      secure: true,
      path: "/",
    });
    request.headers.append("cookie", cookie.split(";")[0]!);
    return siteApp.fetch(request, env);
  };
}

export function registerCalendarRoutes(app: App, read: SessionReader, fragment: SessionReader) {
  app.get("/events", eventPage(read, fragment));
  app.get("/events/past", eventPage(read, fragment));
}

export function registerDetailRoutes(app: App, read: SessionReader, fragment: SessionReader) {
  app.get("/e/:key", eventPage(read, fragment));
}

export function registerEventRoutes(app: App, read: SessionReader, fragment: SessionReader) {
  registerCalendarRoutes(app, read, fragment);
  registerDetailRoutes(app, read, fragment);
  registerEndpoints(app, read, fragment);
}
