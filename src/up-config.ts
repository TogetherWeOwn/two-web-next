export const REQUIRED_SECRETS = [
  "SESSION_SECRET",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_BOT_TOKEN",
] as const;
type RequiredSecret = (typeof REQUIRED_SECRETS)[number];

export const SESSION_SECRET_MIN_LENGTH = 32;

export type ConfigReadiness = { config?: "missing" | "weak" };

export function missingSecrets(env: Partial<Record<RequiredSecret, unknown>>): RequiredSecret[] {
  return REQUIRED_SECRETS.filter((name) => {
    const value = env[name];
    return typeof value !== "string" || value.trim() === "";
  });
}

function isWeakSessionSecret(value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  return value.length < SESSION_SECRET_MIN_LENGTH || value !== value.trim();
}

export function configReadiness(env: Partial<Record<RequiredSecret, unknown>>): ConfigReadiness {
  if (isWeakSessionSecret(env["SESSION_SECRET"])) {
    console.warn(
      `Health check found SESSION_SECRET too weak: it must be at least ${SESSION_SECRET_MIN_LENGTH} characters with no leading or trailing whitespace.`,
      { secret: "SESSION_SECRET" },
    );
    return { config: "weak" };
  }
  const missing = missingSecrets(env);
  if (missing.length === 0) return {};
  console.warn("Health check found required Worker secrets missing.", { missing });
  return { config: "missing" };
}
