import { hmacSha256Hex } from "../bot/signer";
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

const quotaMailbox = (address: string) =>
  address
    .toLowerCase()
    .replace(/^([^+@]+)\+[^@]*@/, "$1@")
    .replace(
      /^([^@]+)@(?:gmail|googlemail)\.com$/,
      (_, local: string) => `${local.replaceAll(".", "")}@gmail.com`,
    );

export async function sendAlertEmailConfirmation(
  mailer: Fetcher,
  appUrl: string,
  secret: string,
  memberId: string,
  address: string,
  pending: { id: string; expiresAt: Date },
) {
  const [confirm, unsubscribe, memberKey, recipientKey] = await Promise.all([
    alertEmailUrl(appUrl, secret, pending.id, pending.expiresAt),
    alertEmailUrl(appUrl, secret, pending.id),
    hmacSha256Hex(secret, `price-alert-confirm-member:${memberId}`),
    hmacSha256Hex(secret, `price-alert-confirm-recipient:${quotaMailbox(address)}`),
  ]);
  const subject = "Confirm your price alert email";
  const text = `Confirm email price alerts from Together We Own within seven days:\n${confirm}\n\nIf you did not request this, you can ignore this message.\n\nUnsubscribe from email price alerts: ${unsubscribe}\n${postalAddress}`;
  const confirmation = { memberKey, recipientKey, registrationId: pending.id };
  try {
    const response = await mailer.fetch("https://price-alert-mailer/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: address, subject, text, confirmation }),
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    // Keep the pending state when a relay response may have followed a send.
    return response.status < 400 || response.status >= 500;
  } catch {
    // Transport errors may contain the recipient; ignore the error details.
    return true;
  }
}
