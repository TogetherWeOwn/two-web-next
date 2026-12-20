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

type Mail = {
  to: string;
  subject: string;
  text: string;
  confirmation?: { memberKey: string; recipientKey: string; registrationId: string };
};

const withUnsubscribe = (body: string, url: string) =>
  `${body}\n\nUnsubscribe from email price alerts: ${url}\n${postalAddress}`;

async function submitMail(
  mailer: Fetcher,
  path: "confirm" | "send",
  mail: Mail,
  idempotencyKey?: string,
) {
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const response = await mailer.fetch(`https://price-alert-mailer/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(mail),
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    return response.status;
  } catch {
    return null;
  }
}

export async function sendAlertEmail(
  mailer: Fetcher,
  to: string,
  body: string,
  unsubscribe: string,
  idempotencyKey?: string,
) {
  const status = await submitMail(
    mailer,
    "send",
    {
      to,
      subject: "Together We Own price alerts",
      text: withUnsubscribe(body, unsubscribe),
    },
    idempotencyKey,
  );
  if (status === null || status >= 500 || (status >= 300 && status < 400)) return "unknown";
  if (status >= 200 && status < 300) return "sent";
  if (status === 422) return "skip";
  return "retry";
}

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
  const body = `Confirm email price alerts from Together We Own within seven days:\n${confirm}\n\nIf you did not request this, you can ignore this message.`;
  const status = await submitMail(mailer, "confirm", {
    to: address,
    subject: "Confirm your price alert email",
    text: withUnsubscribe(body, unsubscribe),
    confirmation: { memberKey, recipientKey, registrationId: pending.id },
  });
  return status === null || status < 400 || status >= 500;
}
