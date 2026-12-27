import type { Sql } from "./sessions";

export const OAUTH_JOURNEY_TTL_SECONDS = 600;
export const OAUTH_JOURNEY_SWEEP_BATCH_SIZE = 1000;
export type OAuthFlow = "auth" | "join";
export type OAuthJourneyStore = {
  issue: (stateHash: string, flow: OAuthFlow) => Promise<boolean>;
  consume: (stateHash: string, flow: OAuthFlow) => Promise<boolean>;
  sweepExpired: () => Promise<number>;
};

const MIGRATION = [
  `create table if not exists web_oauth_journeys (
    state_hash text primary key,
    flow text not null check (flow in ('auth', 'join')),
    expires_at timestamptz not null,
    consumed_at timestamptz
  )`,
  `create index if not exists web_oauth_journeys_expires_at_idx on web_oauth_journeys (expires_at)`,
];

export async function migrateOAuthJourneys(sql: Sql): Promise<void> {
  for (const stmt of MIGRATION) await sql.unsafe(stmt);
}

export function createPostgresOAuthJourneyStore(sql: Sql): OAuthJourneyStore {
  return {
    async issue(stateHash, flow) {
      const rows = await sql<
        { state_hash: string }[]
      >`insert into web_oauth_journeys (state_hash, flow, expires_at)
        values (${stateHash}, ${flow}, statement_timestamp() + ${OAUTH_JOURNEY_TTL_SECONDS} * interval '1 second')
        on conflict (state_hash) do nothing returning state_hash`;
      return rows.length === 1;
    },
    async consume(stateHash, flow) {
      const rows = await sql<{ state_hash: string }[]>`with locked as materialized (
          select state_hash, consumed_at, expires_at from web_oauth_journeys
          where state_hash = ${stateHash} and flow = ${flow} for update
        )
        update web_oauth_journeys j set consumed_at = clock_timestamp()
        from locked where j.state_hash = locked.state_hash
          and locked.consumed_at is null and locked.expires_at > clock_timestamp()
        returning j.state_hash`;
      return rows.length === 1;
    },
    async sweepExpired() {
      const rows = await sql<{ state_hash: string }[]>`delete from web_oauth_journeys
        where state_hash in (
          select state_hash from web_oauth_journeys where expires_at <= statement_timestamp()
          order by expires_at, state_hash limit ${OAUTH_JOURNEY_SWEEP_BATCH_SIZE}
          for update skip locked
        ) returning state_hash`;
      return rows.length;
    },
  };
}

export function createMemoryOAuthJourneyStore(clock: () => number = Date.now): OAuthJourneyStore {
  const rows = new Map<string, { flow: OAuthFlow; expiresAt: number; consumed: boolean }>();
  return {
    async issue(stateHash, flow) {
      if (rows.has(stateHash)) return false;
      rows.set(stateHash, {
        flow,
        expiresAt: clock() + OAUTH_JOURNEY_TTL_SECONDS * 1000,
        consumed: false,
      });
      return true;
    },
    async consume(stateHash, flow) {
      const row = rows.get(stateHash);
      if (!row || row.flow !== flow || row.consumed || row.expiresAt <= clock()) return false;
      row.consumed = true;
      return true;
    },
    async sweepExpired() {
      let n = 0;
      for (const [hash, row] of rows) {
        if (row.expiresAt <= clock()) {
          if (n >= OAUTH_JOURNEY_SWEEP_BATCH_SIZE) break;
          rows.delete(hash);
          n++;
        }
      }
      return n;
    },
  };
}
