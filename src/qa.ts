export const QA_HEADER = "X-TWO-QA-Auth";

export type QaIdentity = { discordId: string; username: string; moderator: boolean };

export const QA_IDENTITIES: Record<string, QaIdentity> = {
  "qa-member": { discordId: "900000000000001396", username: "QA Member", moderator: false },
  "qa-moderator": { discordId: "900000000000001397", username: "QA Moderator", moderator: true },
};

export function qaIdentity(name: string): QaIdentity | undefined {
  return Object.hasOwn(QA_IDENTITIES, name) ? QA_IDENTITIES[name] : undefined;
}

export function isQaFixtureId(userId: string): boolean {
  return Object.values(QA_IDENTITIES).some((identity) => identity.discordId === userId);
}

export const STAGING_APP_URL = "https://next.togetherweown.com";

export const MAX_QA_PRESENTED_TOKEN_LENGTH = 512;

export const MIN_QA_TOKEN_LENGTH = 32;

export function qaEnabled(appUrl: string, qaToken: string | undefined): boolean {
  return (
    appUrl === STAGING_APP_URL &&
    !!qaToken &&
    qaToken.trim() === qaToken &&
    qaToken.length >= MIN_QA_TOKEN_LENGTH &&
    qaToken.length <= MAX_QA_PRESENTED_TOKEN_LENGTH
  );
}

const sha256 = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));

/** Constant-time compare. Blank configured token always fails closed. */
export async function qaTokenMatches(
  configured: string | undefined,
  presented: string,
): Promise<boolean> {
  if (!configured) return false;
  if (presented.length > MAX_QA_PRESENTED_TOKEN_LENGTH) return false;
  const [a, b] = await Promise.all([sha256(configured), sha256(presented)]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export const QA_ATTEMPT_CAPACITY = 10;
const QA_ATTEMPT_REFILL_MS = 1_000;
const QA_ATTEMPT_CAPACITY_MS = QA_ATTEMPT_CAPACITY * QA_ATTEMPT_REFILL_MS;
const QA_MAX_ATTEMPT_CLIENTS = 1024;
const qaAttempts = new Map<string, { balanceMs: number; at: number }>();

export function takeQaAttempt(client: string, now = Date.now()): boolean {
  const prior = qaAttempts.get(client);
  const balanceMs = prior
    ? Math.min(QA_ATTEMPT_CAPACITY_MS, prior.balanceMs + Math.max(0, now - prior.at))
    : QA_ATTEMPT_CAPACITY_MS;
  qaAttempts.delete(client);
  if (qaAttempts.size >= QA_MAX_ATTEMPT_CLIENTS)
    qaAttempts.delete(qaAttempts.keys().next().value as string);
  const allowed = balanceMs >= QA_ATTEMPT_REFILL_MS;
  qaAttempts.set(client, {
    balanceMs: allowed ? balanceMs - QA_ATTEMPT_REFILL_MS : balanceMs,
    at: now,
  });
  return allowed;
}

export function refundQaAttempt(client: string): void {
  const bucket = qaAttempts.get(client);
  if (bucket)
    bucket.balanceMs = Math.min(QA_ATTEMPT_CAPACITY_MS, bucket.balanceMs + QA_ATTEMPT_REFILL_MS);
}
