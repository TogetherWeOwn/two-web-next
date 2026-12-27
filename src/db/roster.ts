import type { Sql } from "../sessions";

export type RosterUpsert = {
  id: string;
  username: string;
  avatar: string | null;
  /** Null when Discord gave no answer about this person. A saved account then keeps its membership. */
  member: boolean | null;
};

const ROSTER_MIGRATION = [
  `create table if not exists users (
    id text primary key,
    username text not null,
    avatar text,
    member boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
];

export async function migrateRoster(sql: Sql): Promise<void> {
  for (const stmt of ROSTER_MIGRATION) await sql.unsafe(stmt);
}

/** Our own time limit ran out, for example while waiting for a connection. */
export class RosterTimeout extends Error {
  constructor() {
    super("Roster deadline elapsed");
  }
}

const ROSTER_WAIT_MS = 2_000;
const ROSTER_STATEMENT_MS = 500;
const ROSTER_LOCK_MS = 400;
const ROSTER_CLEANUP_MARGIN_MS = 250;

/**
 * Refresh before session issuance when healthy; throw on optional failure so
 * the caller can warn and continue.
 */
export async function upsertRosterUser(sql: Sql | null, user: RosterUpsert): Promise<void> {
  if (!sql) return;
  const { id, username, avatar, member } = user;
  await withinRosterDeadline(sql, (tx) =>
    member === null
      ? tx`INSERT INTO users (id, username, avatar, updated_at)
      VALUES (${id}, ${username}, ${avatar}, statement_timestamp())
      ON CONFLICT (id) DO UPDATE SET
        username = excluded.username, avatar = excluded.avatar, updated_at = statement_timestamp()`
      : tx`INSERT INTO users (id, username, avatar, member, updated_at)
      VALUES (${id}, ${username}, ${avatar}, ${member}, statement_timestamp())
      ON CONFLICT (id) DO UPDATE SET
        username = excluded.username, avatar = excluded.avatar,
        member = excluded.member, updated_at = excluded.updated_at`,
  );
}

/** Whether we saved this Discord user before. It uses the same short time limits as the write above. */
export async function rosterUserExists(sql: Sql | null, id: string): Promise<boolean> {
  if (!sql) return false;
  const rows = await withinRosterDeadline(
    sql,
    (tx) => tx<{ id: string }[]>`SELECT id FROM users WHERE id = ${id}`,
  );
  return rows.length > 0;
}

/**
 * The application bound includes acquiring a connection. Local SQL limits
 * cancel actual work, not just the JS wait, and restore even nonzero pooled
 * settings on commit or rollback.
 */
async function withinRosterDeadline<T>(sql: Sql, query: (tx: Sql) => Promise<T>): Promise<T> {
  const store = sql as Sql & {
    begin?: (run: (tx: Sql) => Promise<T>) => Promise<T>;
  };
  const deadlineAt = Date.now() + ROSTER_WAIT_MS;
  let expired = false;
  const check = () => {
    if (expired || Date.now() >= deadlineAt) throw new RosterTimeout();
  };
  const run = async (tx: Sql) => {
    check();
    const result = await query(tx);
    check();
    return result;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new RosterTimeout());
    }, ROSTER_WAIT_MS);
  });
  const work = (async () => {
    if (store.begin) {
      return await store.begin(async (tx) => {
        check();
        const remaining = deadlineAt - Date.now() - ROSTER_CLEANUP_MARGIN_MS;
        if (remaining <= 1) throw new RosterTimeout();
        const statement = Math.min(ROSTER_STATEMENT_MS, remaining);
        const lock = Math.min(ROSTER_LOCK_MS, statement - 1);
        await tx.unsafe(`SET LOCAL statement_timeout = '${statement}ms'`);
        check();
        await tx.unsafe(`SET LOCAL lock_timeout = '${lock}ms'`);
        if (statement > deadlineAt - Date.now() - ROSTER_CLEANUP_MARGIN_MS)
          throw new RosterTimeout();
        return await run(tx);
      });
    }
    return await run(sql);
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    expired = true;
    clearTimeout(timer);
  }
}
