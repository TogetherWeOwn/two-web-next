import { discordFetch } from "./discord-http";
import { sanitizeExceptionClass } from "./exception-class";

const API = "https://discord.com/api/v10";

// Charset-bound Discord IDs, same contract as `isDiscordId` in `./discord`:
// ASCII digits only, nonempty, tested as-is with no trimming, coercion or
// decoding. Kept local (not imported) so the `bin/check-moderators.mjs`
// strip-only CLI never loads `./discord`, whose parameter properties Node's
// type-stripping cannot parse.
function isDiscordId(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

export type GuildMemberRoles = { roles: string[]; joinedAt: string | null };

/**
 * One guild-member lookup, keeping the three outcomes apart that
 * `fetchMemberRoles` collapses to null: Discord answered for a member, the
 * user is not in the guild (404, code 10007), or the lookup failed (admission, config,
 * HTTP failure, non-JSON). A transport rejection still propagates, exactly
 * as before, so each caller classifies it at its own boundary.
 * `rolesKnown` is false when a 200 body carries no roles array, or any
 * entry is not a snowflake: membership is still proven, but no definitive
 * role verdict can be derived from the shape.
 */
type GuildMemberLookup =
  | { kind: "member"; roles: string[]; rolesKnown: boolean; joinedAt: string | null }
  | { kind: "not_member" }
  | { kind: "failed" };

async function lookupGuildMember(
  guildId: string,
  userId: string,
  botToken: string,
): Promise<GuildMemberLookup> {
  if (!isDiscordId(guildId) || !isDiscordId(userId)) return { kind: "failed" };
  if (!botToken || botToken.trim().length === 0) return { kind: "failed" };
  const res = await discordFetch(
    `${API}/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
    {
      headers: { authorization: `Bot ${botToken}` },
    },
  );
  if (res.status === 404) {
    // Only Discord code 10007 (Unknown Member) proves the user is not in
    // the guild. Any other 404 — an unknown guild from a misconfigured
    // guild id, an edge HTML page — falls through to the failed branch
    // below, so the mid-session recheck reads it as inconclusive instead
    // of stripping every privileged session within one cadence.
    const errBody = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (errBody?.code === 10007) return { kind: "not_member" };
  }
  if (!res.ok) {
    console.warn("moderator recompute lookup failed", { status: res.status, guild_id: guildId });
    return { kind: "failed" };
  }
  // Discord answers JSON here; a non-JSON edge response is a failed lookup, not a crash.
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    console.warn("moderator recompute lookup returned non-JSON", { guild_id: guildId });
    return { kind: "failed" };
  }
  const shape =
    typeof body === "object" && body !== null
      ? (body as { roles?: unknown; joined_at?: unknown })
      : null;
  const rawRoles = shape !== null && Array.isArray(shape.roles) ? (shape.roles as unknown[]) : null;
  const rolesKnown = rawRoles !== null && rawRoles.every((r) => isDiscordId(r));
  const roles = rawRoles ? rawRoles.filter((r): r is string => typeof r === "string") : [];
  return {
    kind: "member",
    roles,
    rolesKnown,
    joinedAt: shape !== null && typeof shape.joined_at === "string" ? shape.joined_at : null,
  };
}

export async function fetchMemberRoles(
  guildId: string,
  userId: string,
  botToken: string,
): Promise<GuildMemberRoles | null> {
  const lookup = await lookupGuildMember(guildId, userId, botToken);
  return lookup.kind === "member" ? { roles: lookup.roles, joinedAt: lookup.joinedAt } : null;
}

/** Parse `DISCORD_MODERATOR_ROLE_IDS` ("id1,id2") into snowflakes. Blank = nobody. */
export function parseModeratorRoleIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d{10,25}$/.test(s));
}

function lookupExceptionClass(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.name
      : ((err as { constructor?: { name?: string } })?.constructor?.name ?? "unknown");
  return sanitizeExceptionClass(raw);
}

/** ID intersection, never name matching. A blank allowlist fails closed. */
export function isModerator(memberRoles: string[], moderatorRoleIds: string[]): boolean {
  if (moderatorRoleIds.length === 0) return false;
  const allow = new Set(moderatorRoleIds);
  return memberRoles.some((r) => allow.has(r));
}

export type ModeratorCheck = {
  moderator: boolean;
  membership: "member" | "not_member" | "unknown";
};

/**
 * Check the moderator flag and whether the lookup proved guild membership.
 * Returns `membership: "unknown"` when the allowlist or token is blank (no
 * lookup is attempted) or when Discord's answer is inconclusive.
 */
export async function checkModerator(opts: {
  guildId: string;
  userId: string;
  botToken: string;
  moderatorRoleIds: string[];
}): Promise<ModeratorCheck> {
  if (opts.moderatorRoleIds.length === 0) return { moderator: false, membership: "unknown" };
  if (!opts.botToken || opts.botToken.trim().length === 0)
    return { moderator: false, membership: "unknown" };
  const lookup = await lookupGuildMember(opts.guildId, opts.userId, opts.botToken).catch(
    (err: unknown) => {
      console.warn("moderator recompute lookup transport failed", {
        exception: lookupExceptionClass(err),
        guild_id: opts.guildId,
      });
      return { kind: "failed" } as GuildMemberLookup;
    },
  );
  if (lookup.kind === "not_member") return { moderator: false, membership: "not_member" };
  if (lookup.kind === "failed") return { moderator: false, membership: "unknown" };
  return {
    moderator: isModerator(lookup.roles, opts.moderatorRoleIds),
    membership: "member",
  };
}

/**
 * Recompute the moderator flag for a user. Returns false when the allowlist is
 * blank (no lookup is even attempted) or when Discord cannot answer.
 */
export async function recomputeModerator(opts: {
  guildId: string;
  userId: string;
  botToken: string;
  moderatorRoleIds: string[];
}): Promise<boolean> {
  return (await checkModerator(opts)).moderator;
}

/**
 * Mid-session re-derivation of a session's member/moderator bits. Unlike
 * `recomputeModerator` at login — which fails closed to non-moderator
 * because nothing is granted yet — a live session already holds bits, so
 * only a definitive Discord answer may replace them: a guild-member body
 * whose roles array is well-formed (every entry a snowflake), or a
 * 404 with code 10007 proving the user left the guild. Transport
 * failures, HTTP errors, missing configuration and shape misses resolve
 * to null ("inconclusive: keep the stored bits"), so a Discord outage
 * never strips privilege mid-session; the session's absolute age cap
 * remains the hard bound. A blank moderator allowlist still yields a
 * definitive membership verdict with moderator=false, matching login.
 */
export async function recheckGuildRoles(opts: {
  guildId: string;
  userId: string;
  botToken: string;
  moderatorRoleIds: string[];
}): Promise<{ member: boolean; moderator: boolean } | null> {
  const lookup = await lookupGuildMember(opts.guildId, opts.userId, opts.botToken).catch(
    (err: unknown) => {
      console.warn("session role recheck lookup transport failed", {
        exception: lookupExceptionClass(err),
        guild_id: opts.guildId,
      });
      return { kind: "failed" } as GuildMemberLookup;
    },
  );
  if (lookup.kind === "failed") return null;
  if (lookup.kind === "not_member") return { member: false, moderator: false };
  if (!lookup.rolesKnown) return null;
  return { member: true, moderator: isModerator(lookup.roles, opts.moderatorRoleIds) };
}
