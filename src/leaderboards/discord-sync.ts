import postgres from "postgres";
import { exceptionClass } from "../alerts";
import {
  botDatabaseUrl,
  closeClient,
  databaseOptions,
  databaseUrl,
  installPerRequestStatementBound,
} from "../db/connection";
import type { Env } from "../env";
import { requestClientKey } from "../throttle";

export const KIT_DISCORD_SYNC_ROUTE = {
  method: "GET",
  path: "/leaderboards/discord-sync",
  enabled: true,
  reads: "public",
} as const;

export const DISCORD_SYNC_BURST = 60;
const SYNC_REFILL_MS = 500; // 2 req/s (120/min) sustained per client IP per isolate
const SYNC_CAPACITY_MS = DISCORD_SYNC_BURST * SYNC_REFILL_MS;
const SYNC_MAX_CLIENTS = 1024;
const syncClients = new Map<string, { creditMs: number; at: number }>();

function takeSyncSlot(client: string, now = Date.now()): number {
  const prior = syncClients.get(client);
  const creditMs = prior
    ? Math.min(SYNC_CAPACITY_MS, prior.creditMs + Math.max(0, now - prior.at))
    : SYNC_CAPACITY_MS;
  syncClients.delete(client);
  if (syncClients.size >= SYNC_MAX_CLIENTS)
    syncClients.delete(syncClients.keys().next().value as string);
  const allowed = creditMs >= SYNC_REFILL_MS;
  syncClients.set(client, {
    creditMs: allowed ? creditMs - SYNC_REFILL_MS : creditMs,
    at: now,
  });
  return allowed ? 0 : Math.max(1, Math.ceil((SYNC_REFILL_MS - creditMs) / 1000));
}

export function __resetDiscordSyncRateLimitForTests(): void {
  syncClients.clear();
}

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

export async function discordSyncResponse(
  request: Request,
  env: Pick<
    Env,
    | "DATABASE_URL"
    | "DB"
    | "BOT_DATABASE_URL"
    | "BOT_DB"
    | "DISCORD_GUILD_ID"
    | "CF_VERSION_METADATA"
  >,
): Promise<Response> {
  const versionId = env.CF_VERSION_METADATA?.id?.trim();
  const answer = (list: string | null, status = 200, retryAfter?: number) =>
    Response.json(
      { list },
      {
        status,
        headers: {
          "cache-control": "no-store",
          ...(versionId ? { "x-worker-version-id": versionId } : {}),
          ...(retryAfter !== undefined
            ? { "retry-after": String(retryAfter) }
            : status === 503
              ? { "retry-after": "60" }
              : {}),
        },
      },
    );
  const retryAfter = takeSyncSlot(requestClientKey(request.headers));
  if (retryAfter > 0) return answer(null, 429, retryAfter);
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
    return answer(null, 503);
  } finally {
    await Promise.all(clients.map((client) => closeClient(client, 0)));
  }
}
