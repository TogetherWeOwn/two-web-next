import { FALLBACK_INVITE } from "./invite-fallback";
import { createRateLimitedWarn, type RateLimitedWarn } from "./log-budget";

export { FALLBACK_INVITE };

export class InviteConfigError extends Error {
  constructor() {
    super("DISCORD_INVITE_URL is unusable");
    this.name = "InviteConfigError";
  }
}

let inviteLog: RateLimitedWarn | null = null;
function log(): RateLimitedWarn {
  if (!inviteLog) inviteLog = createRateLimitedWarn({ shedLine: "invite.config.shed" });
  return inviteLog;
}

function discordInvite(url: string): string | null {
  // Require a real HTTPS authority, not missing or extra slashes repaired by URL parsing.
  if (!/^https:\/\/[^/?#@\s]+(?:[/?#]|$)/i.test(url) || /[\u0000-\u001f\u007f\\]/.test(url))
    return null;
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    return null;
  }
  if (parts.protocol !== "https:" || parts.username || parts.password || parts.port) return null;
  if (
    !(
      (parts.hostname === "discord.gg" && /^\/[\w-]+$/.test(parts.pathname)) ||
      (parts.hostname === "discord.com" && /^\/invite\/[\w-]+$/.test(parts.pathname))
    )
  )
    return null;
  // Serialize Unicode before Hono redirects, preserving existing query and fragment escapes.
  return parts.href;
}

export function isInviteConfigUsable(configured: string): boolean {
  return discordInvite(configured) !== null;
}

export function inviteDestination(configured: string): string {
  const destination = discordInvite(configured);
  if (destination) return destination;
  log().warn("invite.config.unusable", { exception: InviteConfigError.name });
  return FALLBACK_INVITE;
}
