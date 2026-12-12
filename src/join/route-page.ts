import type { Hono } from "hono";
import { discordWidgetHealth } from "../discord-widget";
import type { Env } from "../env";
import { inviteDestination } from "../invite";
import { safeNext, sanitizeSource } from "./service";
import { background, JOIN_START_FAILED_NOTICE, type JoinRender } from "./route-shared";

export function registerJoinPageRoutes(app: Hono<{ Bindings: Env }>, render: JoinRender) {
  app.get("/join", (c) => {
    const widgetUrl = discordWidgetHealth.url(c.env.DISCORD_GUILD_ID, background(c));
    const widgetSnapshot = discordWidgetHealth.snapshot(c.env.DISCORD_GUILD_ID);
    const next = safeNext(c.req.query("next"));
    const source = sanitizeSource(c.req.query("source"));
    const notice =
      c.req.query("notice") === JOIN_START_FAILED_NOTICE ? JOIN_START_FAILED_NOTICE : null;
    return render.joinPage(c, {
      inviteUrl: inviteDestination(c.env.DISCORD_INVITE_URL),
      widgetUrl,
      widgetSnapshot,
      next,
      source,
      appUrl: c.env.APP_URL,
      notice,
    });
  });
}
