import type { Env } from "../env";
import { accountPriceAlertsEnabled } from "./account-list-route";
import { type alertDeliveryStore, alertMessage, type Quote, usSteamCents } from "./alert-delivery";
import type { GdaClient } from "./gda";

// Price alert delivery (flag-off): hourly, DM each current member once about
// their Discord alerts at or above GDA's US Steam price.

export const ALERT_GAMES_PER_RUN = 40;
export const ALERT_MEMBERS_PER_RUN = 50;
/** Measured from the scheduled handler's start, after the Steam sync, inside the 15-minute cron limit. */
export const ALERT_RUN_BUDGET_MS = 10 * 60_000;
const DISCORD_API = "https://discord.com/api/v10";

/** Off unless the alert flag is on; runs on the first 10-minute cron of each UTC hour. */
type DeliveryEnv = Parameters<typeof accountPriceAlertsEnabled>[0] & Pick<Env, "DISCORD_BOT_TOKEN">;
export const alertDeliveryDue = (env: DeliveryEnv, scheduledTime: number) =>
  accountPriceAlertsEnabled(env) &&
  (env.DISCORD_BOT_TOKEN ?? "").trim() !== "" &&
  new Date(scheduledTime).getUTCMinutes() < 10;

/**
 * sent; refused: Discord's "cannot send messages to this user" (50007), so the
 * alert is used; unknown: the message request failed before any response and
 * may have been delivered, so the alert is used rather than risk a duplicate;
 * skip: another refusal about this recipient, so the alert stays and the run
 * goes on; retry: a shared failure (credentials, rate limit, outage, redirect),
 * so the alert stays and the run stops.
 */
export type DmOutcome = "sent" | "refused" | "unknown" | "skip" | "retry";
const DISCORD_TIMEOUT_MS = 5_000;

export function discordDm(botToken: string, transport: typeof fetch = fetch) {
  const headers = { authorization: `Bot ${botToken}`, "content-type": "application/json" };
  // Plain fetch keeps the status once headers arrive; a redirect is never followed.
  const post = (path: string, body: unknown) =>
    transport(`${DISCORD_API}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS), // also bounds reading the body
    });
  const json = (res: Response) =>
    res.json().catch(() => null) as Promise<Record<string, unknown> | null>;
  const failed = async (res: Response): Promise<DmOutcome> => {
    if (res.status === 401 || res.status === 429 || res.status < 400 || res.status >= 500)
      return "retry";
    return res.status === 403 && (await json(res))?.code === 50007 ? "refused" : "skip";
  };
  return async (memberId: string, content: string): Promise<DmOutcome> => {
    const channel = await post("/users/@me/channels", { recipient_id: memberId }).catch(() => null);
    if (!channel) return "retry";
    if (channel.status !== 200) return failed(channel);
    const id = (await json(channel))?.id;
    if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id)) return "retry";
    const message = { content, allowed_mentions: { parse: [] } };
    const sent = await post(`/channels/${id}/messages`, message).catch(() => null);
    if (!sent) return "unknown";
    return sent.status === 200 ? "sent" : failed(sent);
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
    skip: 0,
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
      // Room for one more member's two Discord requests and the commit.
      if (clock() - now > ALERT_RUN_BUDGET_MS - 3 * DISCORD_TIMEOUT_MS) break;
      tally.members++;
      let outcome = "retry" as DmOutcome;
      const fired = await store.deliver(memberId, quotes, async (alerts) => {
        // No message fits only with an oversized APP_URL; stop like a send failure.
        const message = alertMessage(alerts, appUrl);
        if (!message) return null;
        outcome = await dm(memberId, message.content);
        return outcome === "retry" || outcome === "skip" ? null : message.shown;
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
