import { Hono } from "hono";
import type { AdminOverrides } from "../../src/admin/guard";
import type { QueuePreviewVars } from "../../src/admin/queue-preview";
import { adminApp as endpoints } from "../../src/admin/routes";
import { decideRoute } from "../../src/route-ownership";
import type { SessionStore } from "../../src/sessions";
import { siteApp } from "./site-app";

export function adminApp(overrides: AdminOverrides | SessionStore = {}) {
  const { db, sessionStore }: AdminOverrides =
    "get" in overrides ? { sessionStore: overrides } : overrides;
  const app = new Hono<QueuePreviewVars>();
  app.get("*", (c, next) => {
    const url = new URL(c.req.url);
    if (url.pathname !== "/admin" && !url.pathname.startsWith("/admin/")) {
      url.pathname = url.pathname === "/" ? "/admin" : "/admin" + url.pathname;
    }
    const request = new Request(
      url.origin === "http://localhost" ? new URL(url.pathname + url.search, c.env.APP_URL) : url,
      c.req.raw,
    );
    if (!decideRoute(request)) return next();
    const env = Object.create(c.env);
    if (sessionStore) env.SESSION_STORE = sessionStore;
    if (db) env.ADMIN_DB = db;
    return siteApp.fetch(request, env);
  });
  app.route("/", endpoints(overrides));
  return app;
}
