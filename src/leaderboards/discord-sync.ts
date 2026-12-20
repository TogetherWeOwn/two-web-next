import postgres from "postgres";
import { exceptionClass } from "../alerts";
import {
  botDatabaseUrl,
  databaseOptions,
  databaseUrl,
  installPerRequestStatementBound,
} from "../db/connection";
import type { Env } from "../env";

export const KIT_DISCORD_SYNC_ROUTE = {
  method: "GET",
  path: "/leaderboards/discord-sync",
  enabled: true,
  reads: "public",
} as const;

/** The members who hide from leaderboards here, as the bot accepts them. */
export const savedHides = (sql: postgres.TransactionSql) => sql`
  select user_id from profiles
  where leaderboard_opt_out and user_id ~ '^[1-9][0-9]{16,19}$'
`;

/**
 * The read time of the bot's copy of our hides, or null when it is not the list
 * members have saved here. The bot asks before every `/leaderboard` and `/rank`
 * and withholds on null, so a hide counts from the moment it is saved, whether
 * or not its delivery has run or worked. Only digests leave either database.
 * Both reads run in a transaction, which keeps them out of Hyperdrive's cache.
 * A bot database of another server is an error, so that the deploy check in
 * scripts/leaderboard-gate.sh cannot pass on it.
 */
export async function confirmedDiscordList(
  web: postgres.Sql,
  bot: postgres.Sql,
  guildId: string,
): Promise<string | null> {
  const held = await bot.begin(
    (tx) => tx<{ web_list: string | null; web_hides_digest: string }[]>`
      select web_list, web_hides_digest
      from web_v1.leaderboard_visibility where guild_id = ${guildId}
    `,
  );
  if (!held[0]) throw new Error("The bot database does not belong to this server.");
  const saved = await web.begin(
    (tx) => tx<{ digest: string }[]>`
      select encode(sha256(convert_to(
        coalesce(string_agg(user_id, ',' order by user_id collate "C"), ''), 'UTF8')), 'hex') as digest
      from (${savedHides(tx)}) saved
    `,
  );
  return held[0].web_hides_digest === saved[0]!.digest ? held[0].web_list : null;
}

/**
 * Whether the bot's database keeps its leaderboards closed on every bot version that
 * does not know this site's hides, also after a restart or a rollback. That is the
 * policy of the bot's migration 0512, whole, on each table a board ranks. Row
 * security skips superusers, so a login it does not bind must not be connected, and
 * the bot must be.
 */
export async function olderDiscordBoardsClosed(bot: postgres.Sql, guildId: string) {
  const [row] = await bot.begin(
    (tx) => tx<{ closed: boolean }[]>`
      select exists (select from web_v1.contract_meta where guild_id = ${guildId})
        and (
          select count(*) = 3 from pg_class ranking
          where ranking.relnamespace = (select oid from pg_namespace where nspname = 'public')
            and ranking.relname in ('member_levels', 'member_season_xp', 'voice_seeding_daily')
            and ranking.relrowsecurity and ranking.relforcerowsecurity
            and (
              select count(*) = 1 and bool_and(
                policy.polcmd = '*' and policy.polroles = '{0}'
                and pg_get_expr(policy.polqual, policy.polrelid)
                  like '%CASE%WHEN%current_query()%member_leaderboard_opt_outs%THEN%leaderboards are closed%boolean%ELSE true%'
              )
              from pg_policy policy where policy.polrelid = ranking.oid
            )
        )
        and (
          select count(*) filter (where pg_has_role(login.oid, 'two_bot_runtime', 'MEMBER')) > 0
            and count(*) filter (where login.rolsuper or login.rolbypassrls) = 0
          from pg_stat_activity session join pg_roles login on login.oid = session.usesysid
          where session.datname = current_database()
        ) as closed
    `,
  );
  return row?.closed === true;
}

/**
 * `list` is what the bot asks for. When it cannot be told, `closed` says whether the
 * bot's older versions still cannot show a board. scripts/leaderboard-gate.sh reads it.
 */
export async function discordSyncResponse(
  env: Pick<Env, "DATABASE_URL" | "DB" | "BOT_DATABASE_URL" | "BOT_DB" | "DISCORD_GUILD_ID">,
): Promise<Response> {
  const answer = (list: string | null, status = 200, closed = false) =>
    Response.json(
      { list, ...(closed && { closed }) },
      {
        status,
        headers: {
          "cache-control": "no-store",
          ...(status === 503 && { "retry-after": "60" }),
        },
      },
    );
  const urls = [databaseUrl(env), botDatabaseUrl(env)];
  if (!urls[0] || !urls[1]) return answer(null, 503);
  const clients: postgres.Sql[] = [];
  try {
    const [web, bot] = urls.map((url) => {
      const client = installPerRequestStatementBound(postgres(url!, databaseOptions));
      clients.push(client);
      return client;
    });
    return answer(await confirmedDiscordList(web!, bot!, env.DISCORD_GUILD_ID));
  } catch (error) {
    console.warn("Could not compare leaderboard hides with the bot.", {
      exception: exceptionClass(error),
    });
    const bot = clients[1];
    const closed = bot && olderDiscordBoardsClosed(bot, env.DISCORD_GUILD_ID).catch(() => false);
    return answer(null, 503, await closed);
  } finally {
    await Promise.allSettled(clients.map((client) => client.end({ timeout: 0 })));
  }
}
