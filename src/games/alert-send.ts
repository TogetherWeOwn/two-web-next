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
const snowflake = /^[0-9]{1,20}$/;

/** Off unless the alert flag is on; runs on the first 10-minute cron of each UTC hour. */
type DeliveryEnv = Parameters<typeof accountPriceAlertsEnabled>[0] &
  Pick<Env, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">;
export const alertDeliveryDue = (env: DeliveryEnv, scheduledTime: number) =>
  accountPriceAlertsEnabled(env) &&
  (env.DISCORD_BOT_TOKEN ?? "").trim() !== "" &&
  snowflake.test(env.DISCORD_GUILD_ID ?? "") &&
  new Date(scheduledTime).getUTCMinutes() < 10;

/**
 * sent; refused: Discord's "cannot send messages to this user" (50007), so the
 * alert is used; unknown: the message request failed without a response or with
 * a 5xx and may have been delivered, so the alert is used rather than risk a
 * duplicate, and the run stops; skip: not a guild member, or no mutual guild
 * (50278), so the alert stays and the run goes on; retry: anything else
 * (credentials, rate limit, edge block, outage, redirect), so the alert stays
 * and the run stops.
 */
export type DmOutcome = "sent" | "refused" | "unknown" | "skip" | "retry";
export type DmSend = (content: string) => Promise<DmOutcome>;
const DISCORD_TIMEOUT_MS = 5_000;
/** Each request inside `deliver`'s transaction (membership, then message) is bounded tighter. */
const SEND_TIMEOUT_MS = 3_000;

/**
 * Open the DM channel before `deliver` starts. The returned send confirms the
 * member is in the guild now (Discord's answer, not the stored flag), then
 * posts the message, so no database work sits between the check and the DM.
 */
export function discordDm(botToken: string, guildId: string, transport: typeof fetch = fetch) {
  const headers = {
    authorization: `Bot ${botToken}`,
    "content-type": "application/json",
    "user-agent": "DiscordBot (https://togetherweown.com, 1)",
  };
  // Plain fetch keeps the status once headers arrive; a redirect is never followed.
  const call = (path: string, body?: unknown, ms = DISCORD_TIMEOUT_MS) =>
    transport(`${DISCORD_API}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(ms), // also bounds reading the body
    });
  const json = (res: Response) =>
    res.json().catch(() => null) as Promise<Record<string, unknown> | null>;
  // Only codes about this one recipient are theirs; any other failure is shared.
  const failed = async (res: Response): Promise<DmOutcome> => {
    const code = [400, 403, 404].includes(res.status) ? (await json(res))?.code : null;
    if (code === 50007) return "refused";
    return code === 50278 || code === 10013 ? "skip" : "retry"; // no mutual guild, Unknown User
  };
  return async (memberId: string): Promise<"skip" | "retry" | DmSend> => {
    if (!snowflake.test(memberId)) return "skip";
    const channel = await call("/users/@me/channels", { recipient_id: memberId }).catch(() => null);
    if (!channel) return "retry";
    const outcome = channel.status === 200 ? null : await failed(channel);
    // A refusal here is about this recipient; the alert stays and the run goes on.
    if (outcome) return outcome === "retry" ? "retry" : "skip";
    const id = (await json(channel))?.id;
    if (typeof id !== "string" || !snowflake.test(id)) return "retry";
    return async (content) => {
      // Membership is checked inside the send, right before the message: someone who left is skipped.
      const member = await call(
        `/guilds/${guildId}/members/${memberId}`,
        undefined,
        SEND_TIMEOUT_MS,
      ).catch(() => null);
      if (!member) return "retry";
      if (member.status !== 200)
        // Only Unknown Member (10007) proves the member left; any other answer is shared.
        return member.status === 404 && (await json(member))?.code === 10007 ? "skip" : "retry";
      const message = { content, allowed_mentions: { parse: [] } };
      const sent = await call(`/channels/${id}/messages`, message, SEND_TIMEOUT_MS).catch(
        () => null,
      );
      if (!sent || sent.status >= 500) return "unknown";
      return sent.status === 200 ? "sent" : failed(sent);
    };
  };
}

type Deps = {
  store: ReturnType<typeof alertDeliveryStore>;
  gda: GdaClient;
  dm: (memberId: string) => Promise<"skip" | "retry" | DmSend>;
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
      const cents = await usSteamCents(gda, steamAppId, clock()).catch(() => null);
      if (cents !== null) quotes.push({ igdbId, steamAppId, cents });
    }
    tally.priced = quotes.length;
    if (quotes.length === 0 || clock() - now > ALERT_RUN_BUDGET_MS) return tally;
    const members = await store.dueMembers(quotes, ALERT_MEMBERS_PER_RUN);
    for (const memberId of members) {
      // Room for one more member's three Discord requests and the commit.
      if (clock() - now > ALERT_RUN_BUDGET_MS - 3 * DISCORD_TIMEOUT_MS) break;
      tally.members++;
      const send = await dm(memberId).catch(() => "retry" as const);
      if (typeof send === "string") {
        tally[send]++;
        if (send === "retry") break;
        continue;
      }
      let outcome: DmOutcome | null = null;
      const fired = await store.deliver(memberId, quotes, async (alerts) => {
        // No message fits only with an oversized APP_URL; stop like a send failure.
        const message = alertMessage(alerts, appUrl);
        outcome = message ? await send(message.content) : "retry";
        tally[outcome]++; // counted now, so a failed commit still shows what Discord did
        return outcome === "retry" || outcome === "skip" ? null : (message?.shown ?? null);
      });
      if (!outcome) continue;
      tally.fired += fired ?? 0;
      // After a shared failure or a possibly delivered 5xx, leave the rest for the next run.
      if (outcome === "retry" || outcome === "unknown") break;
    }
  } catch {
    tally.failed = 1;
  } finally {
    console.info({ event: "price_alerts", ...tally });
  }
  return tally;
}
