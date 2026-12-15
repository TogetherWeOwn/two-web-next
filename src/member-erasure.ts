import { inArray } from "drizzle-orm";
import { events } from "./db/admin-schema";
import { drizzleOver, type UnsafeClient } from "./db/proxy";
import { lockWaitlist, promoteWaitlist } from "./events/waitlist";

export const DISCORD_ID_RE = /^[1-9]\d{0,19}$/;

export class InvalidMemberIdError extends Error {
  constructor(received: unknown) {
    super(
      typeof received === "string" && received.length > 0
        ? "Refusing: malformed Discord id."
        : "Refusing: a Discord id is required.",
    );
    this.name = "InvalidMemberIdError";
  }
}

/** Discord snowflake: decimal digits, at most 20 (a 64-bit id). */
export function isValidDiscordId(id: unknown): id is string {
  return typeof id === "string" && DISCORD_ID_RE.test(id);
}

export function assertDiscordId(id: unknown): asserts id is string {
  if (!isValidDiscordId(id)) throw new InvalidMemberIdError(id);
}

export type ErasureCounts = {
  users: number;
  profiles: number;
  rsvps: number;
  web_sessions: number;
  web_session_grace: number;
  join_attempts: number;
  event_echo_members: number;
  account_retention: number;
};

/**
 * Erasure result: per-table counts plus session-chase forensics. `passes` is
 * the number of chase passes executed and `deletesPerPass` the session rows
 * each pass deleted, in order. On apply results `passes ===
 * deletesPerPass.length` and `web_sessions === sum(deletesPerPass)` hold;
 * dry-run returns `passes: 0` with an empty array next to the counted
 * `web_sessions`. Numbers only, never ids.
 */
export type ErasureResult = ErasureCounts & {
  passes: number;
  deletesPerPass: number[];
};

export const ERASURE_TABLES = [
  "users",
  "profiles",
  "rsvps",
  "web_sessions",
  "web_session_grace",
  "join_attempts",
  "event_echo_members",
  "account_retention",
] as const;

export type ErasureTable = (typeof ERASURE_TABLES)[number];

/** Minimal postgres.js surface the erasure needs: templated queries + begin,
 * plus `unsafe` for the Drizzle bridge the waitlist promotion runs on. */
export type ErasureTx = (<T = Record<string, unknown>[]>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>) &
  UnsafeClient;

export type ErasureSql = ErasureTx & {
  begin: <T>(fn: (tx: ErasureTx) => Promise<T>) => Promise<T>;
};

const zeroCounts = (): ErasureCounts => ({
  users: 0,
  profiles: 0,
  rsvps: 0,
  web_sessions: 0,
  web_session_grace: 0,
  join_attempts: 0,
  event_echo_members: 0,
  account_retention: 0,
});

/** Per-table row counts for one member. Reads only; never row contents. */
export async function countMemberRows(sql: ErasureTx, discordId: string): Promise<ErasureCounts> {
  assertDiscordId(discordId);
  const counts = zeroCounts();
  const [u] = await sql<
    { n: number }[]
  >`select count(*)::int as n from users where id = ${discordId}`;
  const [p] = await sql<
    { n: number }[]
  >`select count(*)::int as n from profiles where user_id = ${discordId}`;
  const [r] = await sql<
    { n: number }[]
  >`select count(*)::int as n from rsvps where user_id = ${discordId}`;
  const [s] = await sql<
    { n: number }[]
  >`select count(*)::int as n from web_sessions where user_id = ${discordId}`;
  const [g] = await sql<
    { n: number }[]
  >`select count(*)::int as n from web_session_grace where user_id = ${discordId}`;
  const [j] = await sql<
    { n: number }[]
  >`select count(*)::int as n from join_attempts where discord_id = ${discordId}`;
  const [e] = await sql<
    { n: number }[]
  >`select count(*)::int as n from event_echo_members where user_id = ${discordId}`;
  const [retention] = await sql<
    { n: number }[]
  >`select count(*)::int as n from account_retention where user_id = ${discordId}`;
  counts.account_retention = retention?.n ?? 0;
  counts.event_echo_members = e?.n ?? 0;
  counts.users = u?.n ?? 0;
  counts.profiles = p?.n ?? 0;
  counts.rsvps = r?.n ?? 0;
  counts.web_sessions = s?.n ?? 0;
  counts.web_session_grace = g?.n ?? 0;
  counts.join_attempts = j?.n ?? 0;
  return counts;
}

async function promoteFreedSeats(
  tx: ErasureTx,
  released: { event_id: number; status: string }[],
): Promise<void> {
  const ids = [...new Set(released.filter((r) => r.status === "going").map((r) => r.event_id))];
  if (ids.length === 0) return;
  const db = drizzleOver(tx);
  const seated = await db.select().from(events).where(inArray(events.id, ids)).orderBy(events.id);
  for (const ev of seated) await lockWaitlist(db, ev.id);
  // Epoch milliseconds, not a timestamptz: a client Drizzle has wrapped
  // parses timestamps as strings, while the CLI's own client returns Dates.
  const [clock] = await tx<
    { ms: number }[]
  >`select extract(epoch from clock_timestamp())::float8 * 1000 as ms`;
  const now = new Date(clock!.ms);
  for (const ev of seated) await promoteWaitlist(db, ev, () => now);
}

/**
 * Erase one member's rows. Dry-run counts only and writes nothing; apply
 * deletes the member's rows in one transaction, promotes the waitlist of
 * every event where the member held a seat, and returns rows removed plus the
 * session-chase pass forensics. The id is validated before any
 * query runs.
 */
export async function eraseMember(
  sql: ErasureSql,
  discordId: string,
  opts: { dryRun: boolean },
): Promise<ErasureResult> {
  assertDiscordId(discordId);
  if (opts.dryRun) {
    const counts = await countMemberRows(sql, discordId);
    return { ...counts, passes: 0, deletesPerPass: [] };
  }
  return sql.begin(async (tx) => {
    const counts = zeroCounts();
    await tx`select id from events
      where id in (select event_id from rsvps where user_id = ${discordId})
      order by id for update`;
    const users = await tx`delete from users where id = ${discordId} returning 1`;
    const profiles = await tx`delete from profiles where user_id = ${discordId} returning 1`;
    const rsvps = await tx<
      { event_id: number; status: string }[]
    >`delete from rsvps where user_id = ${discordId} returning event_id, status`;
    await promoteFreedSeats(tx, rsvps);
    let sessions = 0;
    const deletesPerPass: number[] = [];
    for (;;) {
      const deleted = await tx`delete from web_sessions where user_id = ${discordId} returning 1`;
      sessions += deleted.length;
      deletesPerPass.push(deleted.length);
      // Check for remaining sessions after deleting the date so a fresh sign-in
      // that lands after the final check keeps both records.
      const retention =
        await tx`delete from account_retention where user_id = ${discordId} returning 1`;
      counts.account_retention += retention.length;
      const [remaining] = await tx<
        { n: number }[]
      >`select count(*)::int as n from web_sessions where user_id = ${discordId}`;
      if ((remaining?.n ?? 0) === 0) break;
    }
    const grace = await tx`delete from web_session_grace where user_id = ${discordId} returning 1`;
    const attempts =
      await tx`delete from join_attempts where discord_id = ${discordId} returning 1`;
    const echoes =
      await tx`delete from event_echo_members where user_id = ${discordId} returning 1`;
    counts.event_echo_members = echoes.length;
    counts.users = users.length;
    counts.profiles = profiles.length;
    counts.rsvps = rsvps.length;
    counts.web_sessions = sessions;
    counts.web_session_grace = grace.length;
    counts.join_attempts = attempts.length;
    return { ...counts, passes: deletesPerPass.length, deletesPerPass };
  });
}
