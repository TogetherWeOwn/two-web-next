// DB-backed sessions over Postgres via Hyperdrive in production.
// Local/dev: DATABASE_URL (agent-testdb). Production: a Hyperdrive binding
// plumbed through the same Sql contract (W1/S1 own the binding shape).
//
// Table contract (kept in raw SQL until W3's Drizzle scaffold merges, then
// re-expressed as a Drizzle table on the same `web_sessions` name):
//   web_sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
//     username TEXT NOT NULL, avatar TEXT, member BOOLEAN NOT NULL,
//     moderator BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL,
//     expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ,
//     status_hash TEXT, roles_checked_at TIMESTAMPTZ)
// The cookie carries a random token (`two_` + 32 bytes, base64url); the DB
// stores only its SHA-256 hex. Nothing session-shaped lives in KV.

import {
  createMemoryOAuthJourneyStore,
  createPostgresOAuthJourneyStore,
  migrateOAuthJourneys,
  type OAuthJourneyStore,
} from "./oauth-journeys";

/** Session lifetime: 120-minute sliding window (legacy parity, `docs/parity.md`).
 * Login, authenticated-page rotation and member/admin GET rotation re-stamp the
 * DB expiry and cookie Max-Age; the status probe cookie follows the same value. */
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

/** Immediate-predecessor grace: 10s from winning rotation, bounded also by the
 * predecessor's original expiry. Exact deadline is guest. Lets two overlapping
 * tab requests both authenticate; logout and revoke kill it inside the window. */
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
  /** Fresh authentication: revoke the supplied prior token and insert atomically. */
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
  /** Extend a live row without rotating its bearer or changing identity/roles. */
  renew: (tokenHash: string, expiresAt: Date) => Promise<boolean>;
  /** Non-authenticating probe key, stable across rotation of a live session. */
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
  /** Revoke every live token that shares a stable status/lineage hash. */
  revokeLineage: (statusHash: string) => Promise<void>;
  /** Fresh login (TOG-12284): revoke every live session for this user except
   * the freshly issued token, so a pre-login/pre-join token — and any older
   * concurrent login — cannot survive sign-in. Hash-only, like revoke.
   * Sign-out-everywhere passes REVOKE_ALL_EXCEPT: a hash that matches no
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

// Fixture/backfill helper only (TOG-19721): the canonical DDL for these
// shapes lives in drizzle/1022_web-sessions-oauth-journeys.sql and
// drizzle/1030_session-predecessor-grace.sql and is applied by the migrate
// workflow. The request path must NOT call migrate(): the runtime role holds
// read/write only, no schema CREATE. Tests use this to build disposable
// schemas; its statements stay identical to the migrations.
const MIGRATION = [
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
  // Additive rollout: existing login cookies acquire a probe on their next page.
  `alter table web_sessions add column if not exists status_hash text`,
  // Mid-session role recheck stamp (drizzle/1033): nullable, null = the bits
  // still date from lineage start (created_at), so existing rows recheck on
  // their next privileged request once past the cadence.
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

/** What the statement behind one Postgres get() also observed about its token:
 * the answers statusHash() and roleRecheckDue() would give, read on the same
 * row in the same statement, so callers skip those round trips. */
export type SessionReadFacts = { statusHash: string | null; roleRecheckDue: boolean };

// Keyed by the exact row object get() returned, plus the token it was read
// for. Rows from injected doubles, copies, or other tokens carry no facts,
// and callers then ask the store as before.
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
      // Both writes are one statement. An insert failure rolls back revocation;
      // unlike rotation, an unknown prior cookie does not veto fresh login.
      // Fresh login mints a new lineage: drop any grace the prior token carried
      // as predecessor or successor so a shared-terminal prior cannot linger.
      await sql`with revoked as (
          update web_sessions set revoked_at = now()
          where token_hash = ${oldTokenHash} and revoked_at is null returning 1
        ), pruned as (
          delete from web_session_grace
          where predecessor_hash = ${oldTokenHash} or successor_hash = ${oldTokenHash}
          returning 1
        )
        insert into web_sessions (token_hash, user_id, username, avatar, member, moderator, expires_at)
        values (${replacement.tokenHash}, ${replacement.userId}, ${replacement.username},
          ${replacement.avatar}, ${replacement.member}, ${replacement.moderator}, ${replacement.expiresAt})`;
    },
    async create(s) {
      // A reused hash stops being a grace predecessor once it is live again:
      // live reads win, so drop the shadowed grace row in the same statement.
      await sql`with pruned as (
          delete from web_session_grace where predecessor_hash = ${s.tokenHash} returning 1
        )
        insert into web_sessions (token_hash, status_hash, user_id, username, avatar, member, moderator, expires_at)
        values (${s.tokenHash}, ${s.tokenHash}, ${s.userId}, ${s.username}, ${s.avatar}, ${s.member}, ${s.moderator}, ${s.expiresAt})
        on conflict (token_hash) do update set
          status_hash = excluded.status_hash,
          user_id = excluded.user_id, username = excluded.username, avatar = excluded.avatar,
          member = excluded.member, moderator = excluded.moderator,
          expires_at = excluded.expires_at, revoked_at = null,
          roles_checked_at = clock_timestamp()`;
    },
    async get(tokenHash) {
      // One statement: the live row, else the immediate-predecessor grace.
      // The live branch also answers statusHash() and roleRecheckDue() for
      // this token on the same row (same clauses, same clocks), so a
      // request's session read, role cadence and lineage key cost one
      // round trip instead of three.
      //
      // Grace: same member and lineage, only while the successor is live,
      // unexpired and unrevoked. Fixed 10s deadline from the winning
      // rotation plus the predecessor's own expiry; exact deadline is guest
      // (`>` throughout). No status-key fallback and no history walk. The
      // successor liveness check carries the absolute age cap, so grace dies
      // with the lineage past the cap without its own age column. A grace
      // read has no current bearer: no status key and never a recheck due.
      // A live row always wins over grace (source order).
      const read = () => sql<Record<string, unknown>[]>`select
          user_id, username, avatar, member, moderator, status_hash, role_recheck_due
        from (
          select 0 as source, user_id, username, avatar, member, moderator,
            case when expires_at > clock_timestamp()
              and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
              then coalesce(status_hash, token_hash) end as status_hash,
            (member or moderator)
              and expires_at > clock_timestamp()
              and created_at > clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
              and coalesce(roles_checked_at, created_at) <= clock_timestamp() - make_interval(secs => ${SESSION_ROLE_RECHECK_SECONDS})
              as role_recheck_due
          from web_sessions
          where token_hash = ${tokenHash} and revoked_at is null and expires_at > now()
            and created_at > now() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
          union all
          select 1, g.user_id, g.username, g.avatar, g.member, g.moderator, null::text, false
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
            )
        ) candidate
        order by source
        limit 1`;
      // A schema predating roles_checked_at (migration 1033) still reads the
      // row as before, with no facts: the role refresh then asks the store,
      // fails, warns and keeps the stored bits, as the runbook documents.
      const legacyRead = () => sql<Record<string, unknown>[]>`select
          user_id, username, avatar, member, moderator
        from (
          select 0 as source, user_id, username, avatar, member, moderator
          from web_sessions
          where token_hash = ${tokenHash} and revoked_at is null and expires_at > now()
            and created_at > now() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS})
          union all
          select 1, g.user_id, g.username, g.avatar, g.member, g.moderator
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
            )
        ) candidate
        order by source
        limit 1`;
      let rows: Record<string, unknown>[];
      try {
        rows = await read();
      } catch (err) {
        if ((err as { code?: unknown })?.code !== "42703") throw err;
        const legacy = (await legacyRead())[0];
        return legacy ? toRow(legacy) : null;
      }
      const found = rows[0];
      if (!found) return null;
      const row = toRow(found);
      readFacts.set(row, {
        tokenHash,
        statusHash: found.status_hash == null ? null : String(found.status_hash),
        roleRecheckDue: found.role_recheck_due === true,
      });
      return row;
    },
    async getLive(tokenHash, options) {
      type LiveRow = { user_id: string; member: boolean; remaining_ms: number };
      // Only the proof depends on the role stamp column.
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
      // Store-clock staleness: the DB clock judges its own stamps. A null
      // stamp dates the bits from lineage start, so a pre-1033 row is due
      // once its lineage passes the cadence. Only privileged rows are due:
      // an unprivileged row has no access for a Discord change to revoke.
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
      // One statement: the stamp and (on a definitive answer) the new bits
      // land together, and a live predecessor grace serving this successor
      // gets the same bits so its remaining seconds authorize identically.
      // A row that died or rotated since the read updates nothing. The
      // still-stale clause is the concurrency guard: if a parallel recheck
      // already landed (fresh stamp), this older-read verdict must not
      // overwrite it — first applier wins, and the caller re-reads.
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
      // Check wall-clock liveness after the lock wait, just like rotation. Never
      // recreate a revoked/expired row or let an older request shorten renewal.
      // Past the absolute cap the row refuses renewal without writing.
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
      // Lock before checking eligibility, including no-op rotation. Materializing
      // the locked row keeps the wall-clock check after any lock wait; now() is
      // pinned to transaction start and could renew an expired session.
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
      // One winner: only the deleter inserts the successor and its grace row.
      // Grace keeps the predecessor's own member row for 10s from this commit,
      // bounded by its original expiry; a grandparent grace (successor = old)
      // is pruned so only the immediate predecessor stays valid. Reads never
      // extend the deadline and never mint siblings: get() only follows the
      // stored successor while it is live.
      // The successor carries the source's created_at: rotation preserves the
      // lineage clock instead of restarting it, so the lineage dies with the
      // cap. It likewise carries roles_checked_at, but only when the caller's
      // bits still match the source row: a fresh bearer never freshens the
      // bits' derivation stamp, and if a recheck changed the row after the
      // caller's read, the successor's bits must not inherit the new stamp —
      // a null stamp dates them from lineage start, so they re-derive on the
      // successor's next authorizing read. The successor's bits themselves
      // are the least-privileged combination of the caller's and the deleted
      // row's, so that same race cannot resurrect a cleared bit even while
      // Discord is unavailable to re-derive it; the grace row carries that
      // same combination, so the old bearer cannot outrank its successor
      // during the 10s overlap either. Past the cap the source
      // refuses rotation and plants nothing.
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
      // Single-token revoke also drops any grace the token carries as
      // predecessor or successor, so a revoked successor grants nothing
      // through its predecessor and a revoked predecessor stays dead.
      await sql`with revoked as (
          update web_sessions set revoked_at = now()
          where token_hash = ${tokenHash} and revoked_at is null returning 1
        ), pruned as (
          delete from web_session_grace
          where predecessor_hash = ${tokenHash} or successor_hash = ${tokenHash}
          returning 1
        )
        select 1`;
    },
    async revokeLineage(statusHash) {
      // Lineage revoke drops the lineage's grace rows alongside its live rows;
      // unrelated lineages keep theirs.
      await sql`with revoked as (
          update web_sessions set revoked_at = now()
          where coalesce(status_hash, token_hash) = ${statusHash}
            and revoked_at is null and expires_at > clock_timestamp() returning 1
        ), pruned as (
          delete from web_session_grace where status_hash = ${statusHash} returning 1
        )
        select 1`;
    },
    async revokeUserSessions(userId, exceptTokenHash) {
      // Fresh-login sweep: drop the user's grace rows except any that involve
      // the freshly issued token (fresh tokens carry no grace yet).
      await sql`with revoked as (
          update web_sessions set revoked_at = now()
          where user_id = ${userId} and token_hash != ${exceptTokenHash}
            and revoked_at is null and expires_at > clock_timestamp() returning 1
        ), pruned as (
          delete from web_session_grace
          where user_id = ${userId}
            and predecessor_hash != ${exceptTokenHash} and successor_hash != ${exceptTokenHash}
          returning 1
        )
        select 1`;
    },
    async sweepExpired(now) {
      // `<=`: reads require expires_at > now(), so a row expiring exactly at
      // `now` is already invisible. Idempotent: a second pass matches nothing.
      // General-store full drain; the scheduled pass uses the bounded adapter
      // in `src/jobs/postgres.ts` instead, so daily holds stay capped.
      // Grace drains when either its fixed 10s deadline or the predecessor's
      // own expiry passes.
      // Absolutely-aged rows go too: reads require age < cap, so a row aged
      // exactly the cap is already invisible (`created_at <= now - cap`).
      const ageCutoff = new Date(now.getTime() - SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000);
      const rows = await sql<Record<string, unknown>[]>`delete from web_sessions
        where expires_at <= ${now} or created_at <= ${ageCutoff} returning 1`;
      const grace = await sql<Record<string, unknown>[]>`delete from web_session_grace
        where grace_expires_at <= ${now} or expires_at <= ${now} returning 1`;
      return rows.length + grace.length;
    },
  };
}

/** Test/memory helper. Same contract, no I/O. */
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
  // createdAt is the lineage start (login mint); rotation inherits it, so the
  // clock never restarts. Exclusive boundary like expires_at: age == cap reads
  // dead (`createdAt <= now - cap`). Grace carries no age column: it dies
  // with the lineage because its successor liveness check runs through here.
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
      // Fresh login mints a new lineage: the clock starts now.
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
      // Postgres `on conflict` preserves created_at while resetting the status
      // lineage; mirror it so a re-created hash keeps its lineage clock.
      const prior = rows.get(s.tokenHash);
      rows.set(s.tokenHash, {
        ...s,
        expiresAt: s.expiresAt.getTime(),
        statusHash: s.tokenHash,
        createdAt: prior?.createdAt ?? clock(),
        // The bits a create installs were just derived by its caller (fresh
        // login), mirroring the Postgres on-conflict restamp.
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
      // Still-stale guard, mirroring the PG store: a parallel recheck that
      // already landed freshens the stamp, and this older-read verdict must
      // not overwrite it. (Unprivileged rows are never due, so a
      // privilege-clearing apply also closes the door behind it.)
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
      // live() enforces the absolute cap, so a past-cap source refuses here
      // and plants nothing.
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
      // The successor inherits the lineage start: rotation never restarts the
      // absolute clock, so it dies with the lineage at the cap. It also
      // inherits the role-recheck stamp, but only when the caller's bits
      // still match the source row: a fresh bearer never freshens the bits'
      // derivation time, and bits a recheck changed after the caller's read
      // date from lineage start instead, so the successor re-derives them on
      // its next authorizing read (the PG store's null stamp). Its bits are
      // the least-privileged combination of the caller's and the source's,
      // mirroring the PG store, so that race cannot resurrect a cleared bit;
      // the grace row above carries that same combination.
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

/** Exact minted bearer shape: `two_` + 43 base64url chars (47 total).
 * Check this on the verified cookie value before hashing or any store call:
 * malformed input is guest/no-op with zero store reads. Never a substitute
 * for signature verification — always verify first, then shape-check. */
const SESSION_TOKEN_RE = /^two_[A-Za-z0-9_-]{43}$/;

export function isValidSessionToken(token: unknown): token is string {
  return typeof token === "string" && SESSION_TOKEN_RE.test(token);
}

/** `two_` + 32 random bytes, base64url. ~256 bits: unguessable, URL/cookie-safe. */
export function newSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return `two_${b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
