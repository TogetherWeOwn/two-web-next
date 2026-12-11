import type { Env } from "../env";
import { currentReleaseFields } from "../release-tag";
import { accountPriceAlertsEnabled } from "./account-list-route";
import type { Db } from "../db";
import {
  alertDeliveryStore,
  alertMessage,
  emailAlertBody,
  type Quote,
  usSteamCents,
} from "./alert-delivery";
import { alertEmailEnabled, alertEmailUrl, sendAlertEmail } from "./alert-email-mail";
import { alertStopConfigured, alertStopKey, alertStopUrl } from "./alert-stop";
import { type GdaClient, gdaClient } from "./gda";

export const ALERT_GAMES_PER_RUN = 40;
export const ALERT_MEMBERS_PER_RUN = 50;
/** Measured from the scheduled handler's start, after the Steam sync, inside the 15-minute cron limit. */
export const ALERT_RUN_BUDGET_MS = 10 * 60_000;
const DISCORD_API = "https://discord.com/api/v10";
const snowflake = /^[0-9]{1,20}$/;

/** Off unless the alert flag is on and stop links can be made; runs on the first 10-minute cron of each UTC hour. */
type DeliveryEnv = Parameters<typeof accountPriceAlertsEnabled>[0] &
  Pick<Env, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID" | "ALERT_STOP_SECRET">;
const firstCronOfHour = (scheduledTime: number) => new Date(scheduledTime).getUTCMinutes() < 10;

export const alertDeliveryDue = (env: DeliveryEnv, scheduledTime: number) =>
  accountPriceAlertsEnabled(env) &&
  (env.DISCORD_BOT_TOKEN ?? "").trim() !== "" &&
  snowflake.test(env.DISCORD_GUILD_ID ?? "") &&
  alertStopConfigured(env.ALERT_STOP_SECRET) &&
  firstCronOfHour(scheduledTime);

/**
 * sent, or refused (50007): the alert is used. unknown (no response or a 5xx,
 * may have arrived): used, and the run stops. skip (about this recipient only):
 * kept, the run goes on. retry (any shared failure): kept, the run stops.
 */
export type DmOutcome = "sent" | "refused" | "unknown" | "skip" | "retry";
export type DmSend = (content: () => Promise<string | null>) => Promise<DmOutcome>;
const DISCORD_TIMEOUT_MS = 5_000;
/** Each request inside `deliver`'s transaction (membership, then message) is bounded tighter. */
const SEND_TIMEOUT_MS = 3_000;

type DiscordStep = "open_channel" | "check_membership" | "send_message";

/** Opens the DM channel before `deliver`; the send asks Discord about membership right before posting. */
export function discordDm(botToken: string, guildId: string, transport: typeof fetch = fetch) {
  const headers = {
    authorization: `Bot ${botToken}`,
    "content-type": "application/json",
    "user-agent": "DiscordBot (https://github.com/TogetherWeOwn/two-web-next, 1)",
  };
  const call = async (step: DiscordStep, path: string, ms: number, body?: unknown) => {
    const started = performance.now();
    let response: Response | null = null;
    try {
      response = await transport(`${DISCORD_API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(ms), // also bounds reading the body
      });
    } catch {
      // Fetch errors can include the full Discord URL.
      response = null;
    }
    const status = response?.status ?? null;
    const entry = {
      event: "price_alert_discord",
      step,
      status,
      duration_ms: Math.round(performance.now() - started),
      ...currentReleaseFields(),
    };
    if (status === null || status >= 500)
      console.error("Price alert Discord request failed", entry);
    else if (status === 200) console.info(entry);
    else console.warn(entry);
    return response;
  };
  const json = (res: Response) =>
    res.json().catch(() => null) as Promise<Record<string, unknown> | null>;
  const failed = async (res: Response): Promise<DmOutcome> => {
    const code = [400, 403, 404].includes(res.status) ? (await json(res))?.code : null;
    if (code === 50007) return "refused";
    return code === 50278 || code === 10013 ? "skip" : "retry"; // no mutual guild, Unknown User
  };
  return async (memberId: string): Promise<"skip" | "retry" | DmSend> => {
    if (!snowflake.test(memberId)) return "skip";
    const channel = await call("open_channel", "/users/@me/channels", DISCORD_TIMEOUT_MS, {
      recipient_id: memberId,
    });
    if (!channel) return "retry";
    const outcome = channel.status === 200 ? null : await failed(channel);
    if (outcome) return outcome === "retry" ? "retry" : "skip";
    const id = (await json(channel))?.id;
    if (typeof id !== "string" || !snowflake.test(id)) return "retry";
    return async (content) => {
      const member = await call(
        "check_membership",
        `/guilds/${guildId}/members/${memberId}`,
        SEND_TIMEOUT_MS,
      );
      if (!member) return "retry";
      if (member.status !== 200)
        // Only Unknown Member (10007) proves the member left; any other answer is shared.
        return member.status === 404 && (await json(member))?.code === 10007 ? "skip" : "retry";
      const text = await content();
      if (text === null) return "skip";
      // SUPPRESS_EMBEDS (1 << 2): no link previews. A scanner may still fetch
      // the stop link, so its GET stays read-only.
      const message = { content: text, allowed_mentions: { parse: [] }, flags: 4 };
      const sent = await call("send_message", `/channels/${id}/messages`, SEND_TIMEOUT_MS, message);
      if (!sent || sent.status >= 500) return "unknown";
      return sent.status === 200 ? "sent" : failed(sent);
    };
  };
}

type Deps = {
  store: ReturnType<typeof alertDeliveryStore>;
  gda: GdaClient;
  now: number;
  clock?: () => number;
} & (
  | {
      dm: (memberId: string) => Promise<"skip" | "retry" | DmSend>;
      /** The member's stop link; made before their alerts are locked. */
      stopUrl: (memberId: string) => Promise<string>;
    }
  | {
      email: (
        recipient: { id: string; address: string },
        body: string,
      ) => ReturnType<typeof sendAlertEmail>;
    }
);

/** One pass. Never throws; logs counts only, never members, games or prices. */
export async function deliverPriceAlerts(deps: Deps) {
  const { store, gda, now, clock = Date.now } = deps;
  const channel = "email" in deps ? "email" : "discord";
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
    if (clock() - now > ALERT_RUN_BUDGET_MS) return tally;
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
      // Leave room for the slowest delivery path and the commit.
      if (clock() - now > ALERT_RUN_BUDGET_MS - 3 * DISCORD_TIMEOUT_MS) break;
      tally.members++;
      const send = "dm" in deps ? await deps.dm(memberId).catch(() => "retry" as const) : null;
      if (typeof send === "string") {
        tally[send]++;
        if (send === "retry") break;
        continue;
      }
      const stop = "stopUrl" in deps ? await deps.stopUrl(memberId) : "";
      let outcome: DmOutcome | null = null;
      const fired = await store.deliver(memberId, quotes, async (_, current, recipient) => {
        if ("email" in deps) {
          if (!recipient) return null;
          const shown = await current();
          if (!shown.length) return null;
          outcome = await deps.email(recipient, emailAlertBody(shown));
          tally[outcome]++;
          return outcome === "sent" || outcome === "unknown" ? shown : null;
        }
        if (!send) return null;
        // Built after the membership check, from the alerts still set as read.
        let message = null as ReturnType<typeof alertMessage>;
        outcome = await send(
          async () => (message = alertMessage(await current(), stop))?.content ?? null,
        );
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
    const entry = { event: "price_alerts", channel, ...tally, ...currentReleaseFields() };
    if (tally.failed || tally.retry || tally.unknown)
      console.error("Price alert run interrupted", entry);
    else console.info(entry);
  }
  return tally;
}

/** The scheduled handler's hourly pass: nothing runs unless delivery is due and GDA is configured. */
export async function hourlyPriceAlerts(
  env: DeliveryEnv &
    Parameters<typeof gdaClient>[0] &
    Parameters<typeof alertEmailEnabled>[0] &
    Pick<Env, "APP_URL">,
  scheduledTime: number,
  db: Db | (() => Db),
  now: number,
) {
  const discord = alertDeliveryDue(env, scheduledTime);
  const mailer =
    firstCronOfHour(scheduledTime) && alertEmailEnabled(env) ? env.PRICE_ALERT_MAILER : undefined;
  const gda = discord || mailer ? gdaClient(env) : null;
  if (!gda) return;
  const secret = env.ALERT_STOP_SECRET;
  const key = discord ? await alertStopKey(secret) : null;
  const database = typeof db === "function" ? db() : db;
  if (key) {
    await deliverPriceAlerts({
      store: alertDeliveryStore(database),
      gda,
      dm: discordDm(env.DISCORD_BOT_TOKEN, env.DISCORD_GUILD_ID),
      stopUrl: (memberId) => alertStopUrl(key, env.APP_URL, memberId),
      now,
    });
  }
  if (mailer && secret) {
    await deliverPriceAlerts({
      store: alertDeliveryStore(database, "email"),
      gda,
      email: async ({ address, id }, body) =>
        sendAlertEmail(mailer, address, body, await alertEmailUrl(env.APP_URL, secret, id)),
      now,
    });
  }
}
