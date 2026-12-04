import type { Env } from "../env";
import { accountPriceAlertsEnabled } from "./account-list-route";
import { alertEmailToken } from "./alert-email";
import { ALERT_STOP_PATH, alertStopConfigured } from "./alert-stop";

const postalAddress = "TWO Gaming LLC, 709 Stewart St, Killeen, TX 76541, USA";

type MailEnv = Parameters<typeof accountPriceAlertsEnabled>[0] &
  Pick<Env, "ACCOUNT_GAME_RETENTION_ENABLED" | "PRICE_ALERT_MAILER" | "ALERT_STOP_SECRET">;

export const alertEmailEnabled = (env: MailEnv) =>
  accountPriceAlertsEnabled(env) &&
  env.ACCOUNT_GAME_RETENTION_ENABLED === "true" &&
  !!env.PRICE_ALERT_MAILER &&
  alertStopConfigured(env.ALERT_STOP_SECRET);

export async function alertEmailUrl(appUrl: string, key: string, id: string, expires?: Date) {
  const url = new URL(ALERT_STOP_PATH, appUrl);
  const purpose = expires ? "confirm" : "unsubscribe";
  url.searchParams.set(purpose, await alertEmailToken(key, id, expires));
  return url.href;
}

export async function sendAlertEmail(
  mailer: Fetcher,
  to: string,
  subject: string,
  body: string,
  unsubscribe: string,
  confirmation?: { memberKey: string; recipientKey: string; registrationId: string },
) {
  const text = `${body}\n\nUnsubscribe from email price alerts: ${unsubscribe}\n${postalAddress}`;
  try {
    const path = confirmation ? "confirm" : "send";
    const response = await mailer.fetch(`https://price-alert-mailer/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to, subject, text, confirmation }),
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) return "sent";
    if (response.status === 422) return "skip";
    return response.status >= 400 && response.status < 500 ? "retry" : "unknown";
  } catch {
    // Transport errors may contain the recipient; ignore the error details.
    return "unknown";
  }
}
