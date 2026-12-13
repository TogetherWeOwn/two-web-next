import { exceptionClass } from "./alerts";
import type { Env } from "./env";
import { isQaFixtureId, qaEnabled } from "./qa";
import { parseModeratorRoleIds, recheckGuildRoles } from "./roles";
import { type DbSessionRow, type SessionStore, sessionReadFacts } from "./sessions";

export type RoleRecheckConfig = {
  guildId: string;
  botToken: string;
  moderatorRoleIds: string[];
  qaFixturesExempt: boolean;
};

export function roleRecheckConfigFor(env: Env): RoleRecheckConfig {
  return {
    guildId: env.DISCORD_GUILD_ID ?? "",
    botToken: env.DISCORD_BOT_TOKEN ?? "",
    moderatorRoleIds: parseModeratorRoleIds(env.DISCORD_MODERATOR_ROLE_IDS),
    qaFixturesExempt: qaEnabled(env.APP_URL ?? "", env.QA_AUTH_TOKEN),
  };
}

/**
 * Returns the row the caller must authorize with: the stored row when no
 * recheck is due or the lookup was inconclusive, the row with re-derived
 * bits after a definitive answer, or null when the row stopped being live
 * during the refresh (revoked/expired between the caller's read and the
 * apply) — the caller then follows its existing no-session path.
 */
export async function refreshSessionRoles(
  store: SessionStore,
  tokenHash: string,
  row: DbSessionRow,
  config: RoleRecheckConfig,
): Promise<DbSessionRow | null> {
  if (!row.member && !row.moderator) return row;
  if (config?.qaFixturesExempt && isQaFixtureId(row.userId)) return row;
  try {
    if (!config.guildId?.trim() || !config.botToken?.trim()) return row;
    if (!store.roleRecheckDue || !store.applyRoleRecheck) return row;
    const facts = sessionReadFacts(row, tokenHash);
    if (!(facts ? facts.roleRecheckDue : await store.roleRecheckDue(tokenHash))) return row;
    if (!(facts ? facts.statusHash : await store.statusHash(tokenHash))) return row;
    const bits = await recheckGuildRoles({
      guildId: config.guildId,
      userId: row.userId,
      botToken: config.botToken,
      moderatorRoleIds: config.moderatorRoleIds,
    });
    const applied = await store.applyRoleRecheck(tokenHash, bits);
    if (!applied) {
      return await store.get(tokenHash).catch(() => null);
    }
    return bits ? { ...row, member: bits.member, moderator: bits.moderator } : row;
  } catch (err) {
    console.warn("session role recheck failed; keeping stored session bits", {
      exception: exceptionClass(err),
    });
    return row;
  }
}
