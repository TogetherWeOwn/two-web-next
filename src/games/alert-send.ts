import { discordFetch } from "../discord-http";
import type { Env } from "../env";
import { accountPriceAlertsEnabled } from "./account-list-route";
import { type alertDeliveryStore, alertMessage, type Quote, usSteamCents } from "./alert-delivery";
import type { GdaClient } from "./gda";

// Price alert delivery (flag-off): hourly, DM each current member once about
// their Discord alerts at or above GDA's US Steam price.

export const ALERT_GAMES_PER_RUN = 40;
export const ALERT_MEMBERS_PER_RUN = 50;
/** Leaves most of the cron's wall time for the Steam sync that follows. */
export const ALERT_RUN_BUDGET_MS = 5 * 60_000;
const DISCORD_API = "https://discord.com/api/v10";

/** Off unless the alert flag is on; runs on the first 10-minute cron of each UTC hour. */
type DeliveryEnv = Parameters<typeof accountPriceAlertsEnabled>[0] & Pick<Env, "DISCORD_BOT_TOKEN">;
export const alertDeliveryDue = (env: DeliveryEnv, scheduledTime: number) =>
  accountPriceAlertsEnabled(env) &&
  (env.DISCORD_BOT_TOKEN ?? "").trim() !== "" &&
  new Date(scheduledTime).getUTCMinutes() < 10;

/**
 * sent; refused: Discord's "cannot send messages to this user" (50007), so the
 * alert is used; unknown: the message request failed in flight and may have
 * been delivered, so the alert is used rather than risk a duplicate; retry:
 * nothing was sent (rate limit, outage, credentials), so the alert stays.
 */
export type DmOutcome = "sent" | "refused" | "unknown" | "retry";

export function discordDm(botToken: string, transport: typeof fetch = fetch) {
  const headers = { authorization: `Bot ${botToken}`, "content-type": "application/json" };
  const post = (path: string, body: unknown) =>
    discordFetch(
      `${DISCORD_API}${path}`,
      { method: "POST", headers, body: JSON.stringify(body) },
      transport,
    );
  const refusal = async (res: Response): Promise<DmOutcome> =>
    res.status === 403 &&
    ((await res.json().catch(() => null)) as { code?: unknown } | null)?.code === 50007
      ? "refused"
      : "retry";
  return async (memberId: string, content: string): Promise<DmOutcome> => {
    let channel: Response;
    try {
      channel = await post("/users/@me/channels", { recipient_id: memberId });
    } catch {
      return "retry";
    }
    if (!channel.ok) return refusal(channel);
    const { id } = (await channel.json().catch(() => ({}))) as { id?: unknown };
    if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id)) return "retry";
    try {
      const sent = await post(`/channels/${id}/messages`, {
        content,
        allowed_mentions: { parse: [] },
      });
      return sent.ok ? "sent" : refusal(sent);
    } catch {
      return "unknown";
    }
  };
}

type Deps = {
  store: ReturnType<typeof alertDeliveryStore>;
  gda: GdaClient;
  dm: (memberId: string, content: string) => Promise<DmOutcome>;
  appUrl: string;
  now: number;
  clock?: () => number;
};

/** One pass. Never throws; logs counts only, never members, games or prices. */
export async function deliverPriceAlerts({ store, gda, dm, appUrl, now, clock = Date.now }: Deps) {
  const tally = {
    games: 0,
    priced: 0,
    members: 0,
    fired: 0,
    sent: 0,
    refused: 0,
    unknown: 0,
    retry: 0,
    failed: 0,
  };
  try {
    const due = await store.dueGames(ALERT_GAMES_PER_RUN);
    tally.games = due.length;
    const quotes: Quote[] = [];
    for (const { igdbId, steamAppId } of due) {
      if (clock() - now > ALERT_RUN_BUDGET_MS) break;
      const cents = await usSteamCents(gda, steamAppId, now).catch(() => null);
      if (cents !== null) quotes.push({ igdbId, steamAppId, cents });
    }
    tally.priced = quotes.length;
    if (quotes.length === 0) return tally;
    const members = await store.dueMembers(quotes, ALERT_MEMBERS_PER_RUN);
    for (const memberId of members) {
      if (clock() - now > ALERT_RUN_BUDGET_MS) break;
      tally.members++;
      let outcome = "retry" as DmOutcome;
      const fired = await store.deliver(memberId, quotes, async (alerts) => {
        // No message fits only with an oversized APP_URL; stop like a send failure.
        const message = alertMessage(alerts, appUrl);
        if (!message) return null;
        outcome = await dm(memberId, message.content);
        return outcome === "retry" ? null : message.shown;
      });
      if (fired === 0) continue;
      tally[outcome]++;
      tally.fired += fired ?? 0;
      // After a rate limit, outage or credential failure, leave the rest for the next run.
      if (outcome === "retry") break;
    }
  } catch {
    tally.failed = 1;
  } finally {
    console.info({ event: "price_alerts", ...tally });
  }
  return tally;
}
