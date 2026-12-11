import { assertDiscordId } from "./member-erasure";
import { SESSION_ABSOLUTE_MAX_AGE_SECONDS } from "./sessions";

export type SessionRevocationCounts = { web_sessions: number };

export type SessionRevocationResult = SessionRevocationCounts & {
  passes: number;
  stampsPerPass: number[];
};

export type SessionRevocationTx = <T = Record<string, unknown>[]>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>;

export type SessionRevocationSql = SessionRevocationTx & {
  begin: <T>(fn: (tx: SessionRevocationTx) => Promise<T>) => Promise<T>;
};

export async function countActiveMemberSessions(
  sql: SessionRevocationTx,
  discordId: string,
): Promise<SessionRevocationCounts> {
  assertDiscordId(discordId);
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from web_sessions
    where user_id = ${discordId} and revoked_at is null and expires_at > clock_timestamp()
      and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
  return { web_sessions: row?.n ?? 0 };
}

export async function revokeMemberSessions(
  sql: SessionRevocationSql,
  discordId: string,
  opts: { dryRun: boolean },
): Promise<SessionRevocationResult> {
  assertDiscordId(discordId);
  if (opts.dryRun) {
    const counts = await countActiveMemberSessions(sql, discordId);
    return { ...counts, passes: 0, stampsPerPass: [] };
  }
  return sql.begin(async (tx) => {
    let revoked = 0;
    const stampsPerPass: number[] = [];
    for (;;) {
      const rows = await tx`update web_sessions
        set revoked_at = clock_timestamp()
        where user_id = ${discordId} and revoked_at is null and expires_at > clock_timestamp()
        and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
        returning 1`;
      revoked += rows.length;
      stampsPerPass.push(rows.length);
      const remaining = await countActiveMemberSessions(tx, discordId);
      if (remaining.web_sessions === 0)
        return { web_sessions: revoked, passes: stampsPerPass.length, stampsPerPass };
    }
  });
}
