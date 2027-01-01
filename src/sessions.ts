import {
  createMemoryOAuthJourneyStore,
  createPostgresOAuthJourneyStore,
  migrateOAuthJourneys,
  type OAuthJourneyStore,
} from "./oauth-journeys";

export const SESSION_TTL_SECONDS = 60 * 120;

/** Absolute session age cap: 24 hours from the login that minted the lineage
 * (K2). A row is live only while its sliding expiry is future AND its lineage
 * age is under this cap AND it is unrevoked. Boundary is exclusive like
 * expires_at: age == cap reads dead. Rotation preserves the lineage start (the
 * successor does NOT restart the clock); renewal never extends authority past
 * lineage start + cap. Fresh login (`replace`) mints a new lineage. */
export const SESSION_ABSOLUTE_MAX_AGE_SECONDS = 24 * 3600;

/** Mid-session role recheck cadence: a privileged row (member or moderator)
 * whose Discord-derived bits were last derived — at login (`created_at`) or
 * at the last recheck attempt (`roles_checked_at`) — at least this long ago
 * is due for re-derivation (src/session-role-refresh.ts) before its bits
 * authorize another request. This bounds how long a Discord role or guild
 * membership change can lag behind the stored bits while a session stays
 * active: normally the cadence plus the 10s predecessor grace, and in the
 * worst case close to two cadences plus grace when a lookup already in
 * flight read the pre-change state and restamped the cadence — instead of
 * the 24h lineage cap above. The cap stays the hard bound when Discord
 * cannot answer (an inconclusive attempt restamps the cadence, never the
 * bits). */
export const SESSION_ROLE_RECHECK_SECONDS = 5 * 60;

export const SESSION_PREDECESSOR_GRACE_SECONDS = 10;

export type DbSessionRow = {
  userId: string;
  username: string;
  avatar: string | null;
  member: boolean;
  moderator: boolean;
};

export type SessionStore = {
  journeys: OAuthJourneyStore;
  create: (session: DbSessionRow & { tokenHash: string; expiresAt: Date }) => Promise<void>;
  replace: (
    oldTokenHash: string,
    replacement: DbSessionRow & { tokenHash: string; expiresAt: Date },
  ) => Promise<void>;
  get: (tokenHash: string) => Promise<DbSessionRow | null>;
  /** Read the exact live token row without writes or grace. remainingMs is measured
   * on the store clock at read time, before transport; it is not an epoch deadline.
   * When required, check role freshness against the same clock in the same read. */
  getLive: (
    tokenHash: string,
    options?: { requireFreshRoles: true },
  ) => Promise<{ userId: string; member: boolean; remainingMs: number } | null>;
  /** Mid-session role recheck (SESSION_ROLE_RECHECK_SECONDS): true when the
   * live row carries privilege (member or moderator) and its bits were last
   * derived — login or last recheck attempt — at least the cadence ago, on
   * the store's own clock. Optional so injected test doubles keep the
   * login-only behavior; both real stores implement it. */
  roleRecheckDue?: (tokenHash: string) => Promise<boolean>;
  /** Record a role recheck attempt on a live row: always restamps the
   * cadence; with non-null bits (a definitive Discord answer) also replaces
   * the member/moderator bits on the row and on any live predecessor grace
   * pointing at it. Null bits means the lookup was inconclusive and the
   * stored bits stand. Resolves false when no live row was updated — the
   * row died or rotated, or a parallel recheck already landed (the stamp
   * is fresh), in which case this older-read verdict is discarded and the
   * caller re-reads. */
  applyRoleRecheck?: (
    tokenHash: string,
    bits: { member: boolean; moderator: boolean } | null,
  ) => Promise<boolean>;
  renew: (tokenHash: string, expiresAt: Date) => Promise<boolean>;
  statusHash: (tokenHash: string) => Promise<string | null>;
  isActive: (statusHash: string) => Promise<boolean>;
  /** Rotation: atomically replace an unrevoked, unexpired source; otherwise
   * return false. The successor's member/moderator bits are the
   * least-privileged combination of the caller's and the source row's:
   * rotation never grants privilege, so a caller holding a pre-demotion
   * snapshot cannot resurrect a bit a recheck already cleared. */
  rotate: (
    oldTokenHash: string,
    replacement: DbSessionRow & { tokenHash: string; expiresAt: Date },
  ) => Promise<boolean>;
  revoke: (tokenHash: string) => Promise<void>;
  revokeLineage: (statusHash: string) => Promise<void>;
  /** Sign-out-everywhere passes REVOKE_ALL_EXCEPT: a hash that matches no
   * row, so the sweep takes the presented session too. */
  revokeUserSessions: (userId: string, exceptTokenHash: string) => Promise<void>;
  /** Expiry GC: delete rows reads can no longer see. Returns rows removed.
   * The general store drains all eligible rows in one call. The scheduled
   * `model:prune` pass uses its own bounded adapter (`pgPruneStores` in
   * `src/jobs/postgres.ts`, drained via `drainPruneTable` in
   * `src/jobs/cron.ts`), so scheduler holds stay capped. */
  sweepExpired: (now: Date) => Promise<number>;
};

/**
 * `postgres`/`Hyperdrive` client surface the store needs: one tagged-template
 * call plus `unsafe` for the static migration DDL (postgres.js rejects
 * dynamically-built template calls, so DDL goes through `unsafe` with no
 * interpolated values).
 */
export type Sql = (<T = Record<string, unknown>[]>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>) & { unsafe: (query: string) => Promise<unknown> };

/** A client that can also run several statements in one transaction. */
export type TransactionalSql = Sql & { begin?: (run: (tx: Sql) => Promise<void>) => Promise<void> };

const MIGRATION = [
  `create table if not exists account_retention (
    user_id text primary key,
    protected_at timestamptz not null
  )`,
  `create table if not exists web_sessions (
    token_hash text primary key,
    user_id text not null,
    username text not null,
    avatar text,
    member boolean not null,
    moderator boolean not null default false,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    revoked_at timestamptz
  )`,
  `alter table web_sessions add column if not exists status_hash text`,
  `alter table web_sessions add column if not exists roles_checked_at timestamptz`,
  `update web_sessions set status_hash = token_hash where status_hash is null`,
  `create index if not exists web_sessions_status_hash_idx on web_sessions (status_hash)`,
  `create index if not exists web_sessions_user_id_idx on web_sessions (user_id)`,
  `create index if not exists web_sessions_expires_at_idx on web_sessions (expires_at)`,
  `create table if not exists web_session_grace (
    predecessor_hash text primary key,
    successor_hash text not null,
    status_hash text not null,
    user_id text not null,
    username text not null,
    avatar text,
    member boolean not null,
    moderator boolean not null default false,
    expires_at timestamptz not null,
    grace_expires_at timestamptz not null,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists web_session_grace_successor_hash_idx on web_session_grace (successor_hash)`,
  `create index if not exists web_session_grace_status_hash_idx on web_session_grace (status_hash)`,
  `create index if not exists web_session_grace_user_id_idx on web_session_grace (user_id)`,
  `create index if not exists web_session_grace_grace_expires_at_idx on web_session_grace (grace_expires_at)`,
];

export async function migrate(sql: Sql): Promise<void> {
  for (const stmt of MIGRATION) await sql.unsafe(stmt);
  await migrateOAuthJourneys(sql);
}

function toRow(r: Record<string, unknown>): DbSessionRow {
  return {
    userId: String(r.user_id),
    username: String(r.username),
    avatar: r.avatar == null ? null : String(r.avatar),
    member: r.member === true,
    moderator: r.moderator === true,
  };
}

export type SessionReadFacts = { statusHash: string | null; roleRecheckDue: boolean };

const readFacts = new WeakMap<DbSessionRow, SessionReadFacts & { tokenHash: string }>();

export function sessionReadFacts(row: DbSessionRow, tokenHash: string): SessionReadFacts | null {
  const facts = readFacts.get(row);
  return facts?.tokenHash === tokenHash
    ? { statusHash: facts.statusHash, roleRecheckDue: facts.roleRecheckDue }
    : null;
}

export function createPostgresSessionStore(sql: Sql): SessionStore {
  return {
    journeys: createPostgresOAuthJourneyStore(sql),
    async replace(oldTokenHash, replacement) {
      if (oldTokenHash === replacement.tokenHash)
        throw new Error("Session replacement must use a fresh token");
      // Erasure locks sessions before the date. Reading revoked here enforces
      // that same order even when the previous session has already disappeared.
      await sql`with revoked as (
          update web_sessions set revoked_at = statement_timestamp()
          where token_hash = ${oldTokenHash} and revoked_at is null returning revoked_at
        ), recorded as (
          insert into account_retention (user_id, protected_at)
          values (${replacement.userId}, coalesce((select revoked_at from revoked), statement_timestamp()))
          on conflict (user_id) do update set
            protected_at = greatest(account_retention.protected_at, excluded.protected_at)
          returning user_id
        ), pruned as (
          delete from web_session_grace
          where predecessor_hash = ${oldTokenHash} or successor_hash = ${oldTokenHash}
          returning 1
        )
        insert into web_sessions (token_hash, user_id, username, avatar, member, moderator, expires_at, created_at)
        values (${replacement.tokenHash}, (select user_id from recorded), ${replacement.username},
          ${replacement.avatar}, ${replacement.member}, ${replacement.moderator}, ${replacement.expiresAt}, statement_timestamp())`;
    },
    async create(s) {
      await sql`with recorded as (
          insert into account_retention (user_id, protected_at) values (${s.userId}, statement_timestamp())
          on conflict (user_id) do update set
            protected_at = greatest(account_retention.protected_at, excluded.protected_at)
          returning user_id
        ), pruned as (
          delete from web_session_grace where predecessor_hash = ${s.tokenHash} returning 1
        )
        insert into web_sessions (token_hash, status_hash, user_id, username, avatar, member, moderator, expires_at, created_at)
        values (${s.tokenHash}, ${s.tokenHash}, (select user_id from recorded), ${s.username}, ${s.avatar}, ${s.member}, ${s.moderator}, ${s.expiresAt}, statement_timestamp())
        on conflict (token_hash) do update set
          status_hash = excluded.status_hash,
          user_id = excluded.user_id, username = excluded.username, avatar = excluded.avatar,
          member = excluded.member, moderator = excluded.moderator,
          expires_at = excluded.expires_at, revoked_at = null,
          roles_checked_at = clock_timestamp()`;
    },
    async get(tokenHash) {
      const live = () => sql<Record<string, unknown>[]>`select
          user_id, username, avatar, member, moderator,
          case when expires_at > clock_timestamp()
            and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
            then coalesce(status_hash, token_hash) end as status_hash,
          (member or moderator)
            and expires_at > clock_timestamp()
            and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
            and coalesce(roles_checked_at, created_at) <= clock_timestamp() - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})
            as role_recheck_due
        from web_sessions
        where token_hash = ${tokenHash} and revoked_at is null and expires_at > statement_timestamp()
          and created_at > statement_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
      let rows: Record<string, unknown>[];
      try {
        rows = await live();
      } catch (err) {
        if ((err as { code?: unknown })?.code !== "42703") throw err;
        rows = await sql<
          Record<string, unknown>[]
        >`select user_id, username, avatar, member, moderator
          from web_sessions
          where token_hash = ${tokenHash} and revoked_at is null and expires_at > statement_timestamp()
            and created_at > statement_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
      }
      const found = rows[0];
      if (found) {
        const row = toRow(found);
        if ("role_recheck_due" in found) {
          readFacts.set(row, {
            tokenHash,
            statusHash: found.status_hash == null ? null : String(found.status_hash),
            roleRecheckDue: found.role_recheck_due === true,
          });
        }
        return row;
      }
      const grace = await sql<
        Record<string, unknown>[]
      >`select g.user_id, g.username, g.avatar, g.member, g.moderator
        from web_session_grace g
        where g.predecessor_hash = ${tokenHash}
          and g.grace_expires_at > clock_timestamp()
          and g.expires_at > clock_timestamp()
          and exists (
            select 1 from web_sessions s
            where s.token_hash = g.successor_hash
              and s.revoked_at is null and s.expires_at > clock_timestamp()
              and s.created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
              and s.user_id = g.user_id
              and coalesce(s.status_hash, s.token_hash) = g.status_hash
          )`;
      const g = grace[0];
      if (!g) return null;
      const row = toRow(g);
      readFacts.set(row, { tokenHash, statusHash: null, roleRecheckDue: false });
      return row;
    },
    async getLive(tokenHash, options) {
      type LiveRow = { user_id: string; member: boolean; remaining_ms: number };
      const readLive = () => sql<LiveRow[]>`
        with db_clock as (select clock_timestamp() as observed_at)
        select user_id, member,
          floor(extract(epoch from (least(expires_at,
            created_at + make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})) - observed_at))
            * 1000)::double precision as remaining_ms
        from web_sessions cross join db_clock
        where token_hash = ${tokenHash} and revoked_at is null and expires_at > observed_at
          and created_at > observed_at - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
      const [row] = options?.requireFreshRoles
        ? await sql<LiveRow[]>`
          with db_clock as (select clock_timestamp() as observed_at)
          select user_id, member,
            floor(extract(epoch from (least(expires_at,
              created_at + make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})) - observed_at))
              * 1000)::double precision as remaining_ms
          from web_sessions cross join db_clock
          where token_hash = ${tokenHash} and revoked_at is null and expires_at > observed_at
            and created_at > observed_at - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
            and coalesce(roles_checked_at, created_at) > observed_at - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})`
        : await readLive();
      return row
        ? { userId: row.user_id, member: row.member === true, remainingMs: row.remaining_ms }
        : null;
    },
    async roleRecheckDue(tokenHash) {
      const rows = await sql<{ due: boolean }[]>`select exists (
        select 1 from web_sessions where token_hash = ${tokenHash}
          and revoked_at is null and expires_at > clock_timestamp()
          and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
          and (member or moderator)
          and coalesce(roles_checked_at, created_at) <= clock_timestamp() - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})
      ) as due`;
      return rows[0]?.due === true;
    },
    async applyRoleRecheck(tokenHash, bits) {
      if (!bits) {
        const rows = await sql<Record<string, unknown>[]>`update web_sessions
          set roles_checked_at = clock_timestamp()
          where token_hash = ${tokenHash} and revoked_at is null
            and expires_at > clock_timestamp()
            and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
            and coalesce(roles_checked_at, created_at) <= clock_timestamp() - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})
          returning 1`;
        return rows.length > 0;
      }
      const rows = await sql<Record<string, unknown>[]>`with updated as (
          update web_sessions
          set member = ${bits.member}, moderator = ${bits.moderator},
            roles_checked_at = clock_timestamp()
          where token_hash = ${tokenHash} and revoked_at is null
            and expires_at > clock_timestamp()
            and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
            and coalesce(roles_checked_at, created_at) <= clock_timestamp() - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})
          returning 1
        ), grace as (
          update web_session_grace set member = ${bits.member}, moderator = ${bits.moderator}
          where successor_hash = ${tokenHash} and exists (select 1 from updated) returning 1
        )
        select (select count(*)::int from updated) as updated`;
      return Number(rows[0]?.updated ?? 0) > 0;
    },
    async renew(tokenHash, expiresAt) {
      const rows = await sql<{ renewed: number }[]>`with locked as materialized (
          select token_hash, revoked_at, expires_at, created_at from web_sessions
          where token_hash = ${tokenHash} for update
        )
        update web_sessions set expires_at = greatest(web_sessions.expires_at, ${expiresAt})
        from locked where web_sessions.token_hash = locked.token_hash
          and locked.revoked_at is null and locked.expires_at > clock_timestamp()
          and locked.created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
        returning 1 as renewed`;
      return rows.length > 0;
    },
    async statusHash(tokenHash) {
      const rows = await sql<
        { status_hash: string }[]
      >`select coalesce(status_hash, token_hash) as status_hash
        from web_sessions where token_hash = ${tokenHash}
          and revoked_at is null and expires_at > clock_timestamp()
          and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
      return rows[0]?.status_hash ?? null;
    },
    async isActive(statusHash) {
      const rows = await sql<{ active: boolean }[]>`select exists (
        select 1 from web_sessions where coalesce(status_hash, token_hash) = ${statusHash}
          and revoked_at is null and expires_at > clock_timestamp()
          and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
      ) as active`;
      return rows[0]?.active === true;
    },
    async rotate(oldTokenHash, replacement) {
      if (oldTokenHash === replacement.tokenHash) {
        const rows = await sql<Record<string, unknown>[]>`with locked as materialized (
            select token_hash, revoked_at, expires_at, created_at from web_sessions
            where token_hash = ${oldTokenHash} for update
          )
          select count(*)::int as n from locked
          where revoked_at is null and expires_at > clock_timestamp()
            and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})`;
        return Number(rows[0]?.n ?? 0) > 0;
      }
      const rows = await sql<Record<string, unknown>[]>`with locked as materialized (
          select token_hash, revoked_at, expires_at, created_at, user_id, username, avatar, member, moderator,
            coalesce(status_hash, token_hash) as status_hash
          from web_sessions where token_hash = ${oldTokenHash} for update
        ), deleted as (
          delete from web_sessions using locked
          where web_sessions.token_hash = locked.token_hash
            and locked.revoked_at is null and locked.expires_at > clock_timestamp()
            and locked.created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
          returning web_sessions.token_hash as old_hash,
            coalesce(web_sessions.status_hash, web_sessions.token_hash) as status_hash,
            web_sessions.user_id, web_sessions.username, web_sessions.avatar,
            web_sessions.member, web_sessions.moderator, web_sessions.expires_at,
            web_sessions.created_at, web_sessions.roles_checked_at
        ), pruned as (
          delete from web_session_grace using deleted
          where web_session_grace.successor_hash = deleted.old_hash
          returning 1
        ), inserted as (
          insert into web_sessions (token_hash, status_hash, user_id, username, avatar, member, moderator, expires_at, created_at, roles_checked_at)
          select ${replacement.tokenHash}, deleted.status_hash, ${replacement.userId}, ${replacement.username},
            ${replacement.avatar}, ${replacement.member} and deleted.member,
            ${replacement.moderator} and deleted.moderator, ${replacement.expiresAt},
            deleted.created_at,
            case when deleted.member = ${replacement.member}
              and deleted.moderator = ${replacement.moderator}
              then deleted.roles_checked_at end
          from deleted
          on conflict (token_hash) do update set
            status_hash = excluded.status_hash,
            user_id = excluded.user_id, username = excluded.username, avatar = excluded.avatar,
            member = excluded.member, moderator = excluded.moderator,
            expires_at = excluded.expires_at, revoked_at = null,
            created_at = excluded.created_at, roles_checked_at = excluded.roles_checked_at
          returning 1
        ), grace as (
          insert into web_session_grace
            (predecessor_hash, successor_hash, status_hash, user_id, username, avatar, member, moderator, expires_at, grace_expires_at)
          select deleted.old_hash, ${replacement.tokenHash}, deleted.status_hash,
            deleted.user_id, deleted.username, deleted.avatar,
            ${replacement.member} and deleted.member,
            ${replacement.moderator} and deleted.moderator, deleted.expires_at,
            clock_timestamp() + make_interval(secs => ${SESSION_PREDECESSOR_GRACE_SECONDS})
          from deleted
          on conflict (predecessor_hash) do update set
            successor_hash = excluded.successor_hash, status_hash = excluded.status_hash,
            user_id = excluded.user_id, username = excluded.username, avatar = excluded.avatar,
            member = excluded.member, moderator = excluded.moderator,
            expires_at = excluded.expires_at, grace_expires_at = excluded.grace_expires_at
          returning 1
        )
        select (select count(*)::int from deleted) as rotated`;
      return Number(rows[0]?.rotated ?? 0) > 0;
    },
    async revoke(tokenHash) {
      await sql`with revoked as (
          update web_sessions set revoked_at = statement_timestamp()
          where token_hash = ${tokenHash} and revoked_at is null returning 1
        ), pruned as (
          delete from web_session_grace
          where predecessor_hash = ${tokenHash} or successor_hash = ${tokenHash}
          returning 1
        )
        select 1`;
    },
    async revokeLineage(statusHash) {
      await sql`with revoked as (
          update web_sessions set revoked_at = statement_timestamp()
          where coalesce(status_hash, token_hash) = ${statusHash}
            and revoked_at is null and expires_at > clock_timestamp() returning 1
        ), pruned as (
          delete from web_session_grace where status_hash = ${statusHash} returning 1
        )
        select 1`;
    },
    async revokeUserSessions(userId, exceptTokenHash) {
      // One transaction: if any pass fails, the caller's own session stays live too, so a
      // retried sign-out sweeps again. A caller's own transaction has no begin.
      const sweep = async (tx: Sql) => {
        // Serialize concurrent sweeps for the same user so two simultaneous
        // "Sign out everywhere" requests never deadlock on overlapping rows.
        await tx`select pg_advisory_xact_lock(hashtextextended(${`web_sessions:revoke:${userId}`}, 0))`;
        // Rotation keeps the lineage key, so these keys also name successors we cannot see yet.
        // A sign-in that arrives later has another key and is left alone.
        const found = await tx<{ lineage: string }[]>`
          select distinct coalesce(status_hash, token_hash) as lineage from web_sessions
          where user_id = ${userId} and token_hash != ${exceptTokenHash}
            and revoked_at is null and expires_at > clock_timestamp()`;
        if (found.length === 0) return;
        const lineages = found.map(({ lineage }) => lineage).join(",");
        // A rotation that already holds its row commits a successor that this statement's
        // snapshot misses. Repeat with a fresh snapshot until no live session is left.
        let live = found.length;
        while (live > 0) {
          const rows = await tx<{ live: number }[]>`with live as materialized (
              select token_hash from web_sessions
              where user_id = ${userId} and token_hash != ${exceptTokenHash}
                and coalesce(status_hash, token_hash) = any(string_to_array(${lineages}, ','))
                and revoked_at is null and expires_at > clock_timestamp()
            ), revoked as (
              update web_sessions set revoked_at = statement_timestamp() from live
              where web_sessions.token_hash = live.token_hash
                and web_sessions.revoked_at is null returning 1
            )
            select count(*)::int as live from live`;
          live = Number(rows[0]?.live ?? 0);
        }
        // Grace gives nothing without a live successor. Skip rows that another request holds:
        // waiting for one while we hold sessions could deadlock.
        await tx`delete from web_session_grace where predecessor_hash in (
            select predecessor_hash from web_session_grace
            where user_id = ${userId}
              and status_hash = any(string_to_array(${lineages}, ','))
              and predecessor_hash != ${exceptTokenHash} and successor_hash != ${exceptTokenHash}
            for update skip locked
          )`;
      };
      const client: TransactionalSql = sql;
      await (client.begin ? client.begin(sweep) : sweep(sql));
    },
    async sweepExpired(now) {
      const ageCutoff = new Date(now.getTime() - SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000);
      const rows = await sql<Record<string, unknown>[]>`delete from web_sessions
        where expires_at <= ${now} or created_at <= ${ageCutoff} returning 1`;
      const grace = await sql<Record<string, unknown>[]>`delete from web_session_grace
        where grace_expires_at <= ${now} or expires_at <= ${now} returning 1`;
      return rows.length + grace.length;
    },
  };
}

export function createMemorySessionStore(clock: () => number = Date.now): SessionStore {
  const rows = new Map<
    string,
    DbSessionRow & {
      expiresAt: number;
      statusHash: string;
      createdAt: number;
      rolesCheckedAt: number;
    }
  >();
  const grace = new Map<
    string,
    DbSessionRow & {
      successorHash: string;
      statusHash: string;
      expiresAt: number;
      graceExpiresAt: number;
    }
  >();
  const live = (hash: string) => {
    const r = rows.get(hash);
    if (
      !r ||
      r.expiresAt <= clock() ||
      r.createdAt <= clock() - SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000
    ) {
      rows.delete(hash);
      return null;
    }
    return r;
  };
  const dropGraceForToken = (hash: string) => {
    grace.delete(hash);
    for (const [pre, g] of grace) {
      if (g.successorHash === hash) grace.delete(pre);
    }
  };
  return {
    journeys: createMemoryOAuthJourneyStore(clock),
    async replace(oldHash, replacement) {
      if (oldHash === replacement.tokenHash || rows.has(replacement.tokenHash)) {
        throw new Error("Session replacement must use a fresh token");
      }
      rows.delete(oldHash);
      dropGraceForToken(oldHash);
      rows.set(replacement.tokenHash, {
        ...replacement,
        expiresAt: replacement.expiresAt.getTime(),
        statusHash: replacement.tokenHash,
        createdAt: clock(),
        rolesCheckedAt: clock(),
      });
    },
    async create(s) {
      grace.delete(s.tokenHash);
      const prior = rows.get(s.tokenHash);
      rows.set(s.tokenHash, {
        ...s,
        expiresAt: s.expiresAt.getTime(),
        statusHash: s.tokenHash,
        createdAt: prior?.createdAt ?? clock(),
        rolesCheckedAt: clock(),
      });
    },
    async get(hash) {
      const r = live(hash);
      if (r) {
        return {
          userId: r.userId,
          username: r.username,
          avatar: r.avatar,
          member: r.member,
          moderator: r.moderator,
        };
      }
      const g = grace.get(hash);
      if (!g) return null;
      if (g.graceExpiresAt <= clock() || g.expiresAt <= clock()) {
        grace.delete(hash);
        return null;
      }
      const successor = live(g.successorHash);
      if (!successor || successor.userId !== g.userId || successor.statusHash !== g.statusHash) {
        return null;
      }
      return {
        userId: g.userId,
        username: g.username,
        avatar: g.avatar,
        member: g.member,
        moderator: g.moderator,
      };
    },
    async getLive(hash, options) {
      const r = rows.get(hash);
      if (!r) return null;
      const observedAt = clock();
      if (
        options?.requireFreshRoles &&
        r.rolesCheckedAt <= observedAt - SESSION_ROLE_RECHECK_SECONDS * 1000
      )
        return null;
      const remainingMs =
        Math.min(r.expiresAt, r.createdAt + SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000) - observedAt;
      return remainingMs > 0 ? { userId: r.userId, member: r.member, remainingMs } : null;
    },
    async roleRecheckDue(hash) {
      const r = live(hash);
      if (!r || (!r.member && !r.moderator)) return false;
      return r.rolesCheckedAt <= clock() - SESSION_ROLE_RECHECK_SECONDS * 1000;
    },
    async applyRoleRecheck(hash, bits) {
      const r = live(hash);
      if (!r) return false;
      if (r.rolesCheckedAt > clock() - SESSION_ROLE_RECHECK_SECONDS * 1000) return false;
      r.rolesCheckedAt = clock();
      if (bits) {
        r.member = bits.member;
        r.moderator = bits.moderator;
        for (const g of grace.values()) {
          if (g.successorHash === hash) {
            g.member = bits.member;
            g.moderator = bits.moderator;
          }
        }
      }
      return true;
    },
    async renew(hash, expiresAt) {
      const r = live(hash);
      if (!r) return false;
      r.expiresAt = Math.max(r.expiresAt, expiresAt.getTime());
      return true;
    },
    async statusHash(hash) {
      return live(hash)?.statusHash ?? null;
    },
    async isActive(statusHash) {
      for (const hash of rows.keys()) {
        if (live(hash)?.statusHash === statusHash) return true;
      }
      return false;
    },
    async rotate(oldHash, replacement) {
      const source = live(oldHash);
      if (!source) return false;
      if (oldHash === replacement.tokenHash) return true;
      for (const [pre, g] of grace) {
        if (g.successorHash === oldHash) grace.delete(pre);
      }
      grace.set(oldHash, {
        userId: source.userId,
        username: source.username,
        avatar: source.avatar,
        member: replacement.member && source.member,
        moderator: replacement.moderator && source.moderator,
        successorHash: replacement.tokenHash,
        statusHash: source.statusHash,
        expiresAt: source.expiresAt,
        graceExpiresAt: clock() + SESSION_PREDECESSOR_GRACE_SECONDS * 1000,
      });
      rows.delete(oldHash);
      rows.set(replacement.tokenHash, {
        ...replacement,
        member: replacement.member && source.member,
        moderator: replacement.moderator && source.moderator,
        expiresAt: replacement.expiresAt.getTime(),
        statusHash: source.statusHash,
        createdAt: source.createdAt,
        rolesCheckedAt:
          replacement.member === source.member && replacement.moderator === source.moderator
            ? source.rolesCheckedAt
            : source.createdAt,
      });
      return true;
    },
    async revoke(hash) {
      rows.delete(hash);
      dropGraceForToken(hash);
    },
    async revokeLineage(statusHash) {
      for (const [hash, r] of rows) {
        if (r.statusHash === statusHash) rows.delete(hash);
      }
      for (const [pre, g] of grace) {
        if (g.statusHash === statusHash) grace.delete(pre);
      }
    },
    async revokeUserSessions(userId, exceptTokenHash) {
      for (const [hash, r] of rows) {
        if (hash !== exceptTokenHash && r.userId === userId && r.expiresAt > clock())
          rows.delete(hash);
      }
      for (const [pre, g] of grace) {
        if (g.userId === userId && pre !== exceptTokenHash && g.successorHash !== exceptTokenHash) {
          grace.delete(pre);
        }
      }
    },
    async sweepExpired(now) {
      const t = now.getTime();
      const ageCutoff = t - SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000;
      let n = 0;
      for (const [k, r] of rows) {
        if (r.expiresAt <= t || r.createdAt <= ageCutoff) {
          rows.delete(k);
          n++;
        }
      }
      for (const [pre, g] of grace) {
        if (g.graceExpiresAt <= t || g.expiresAt <= t) {
          grace.delete(pre);
          n++;
        }
      }
      return n;
    },
  };
}

/** Except-hash meaning "no exception" for revokeUserSessions: the empty
 * string never equals a SHA-256 hex token_hash, so the sweep revokes every
 * live row for the user, including the presented session. Pass a real hash
 * only to spare exactly one live token (fresh login). */
export const REVOKE_ALL_EXCEPT = "";

/** SHA-256 hex of a session token. Tokens are compared by hash only. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SESSION_TOKEN_RE = /^two_[A-Za-z0-9_-]{43}$/;

export function isValidSessionToken(token: unknown): token is string {
  return typeof token === "string" && SESSION_TOKEN_RE.test(token);
}

export function newSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return `two_${b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
