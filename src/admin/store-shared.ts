import { and, eq, getTableColumns, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Db } from "../db/index";
import { activityLog } from "../db/admin-schema";

export type Actor = { id: string; username: string };

const MODERATOR_WRITE_DB_TIMEOUT_MS = 2000;

export async function boundModeratorWrite(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(
    sql`select set_config('lock_timeout', ${`${MODERATOR_WRITE_DB_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${MODERATOR_WRITE_DB_TIMEOUT_MS}ms`}, true)`,
  );
}

/**
 * Matches the row a create form already made: the same moderator, the same
 * values, minutes ago. A form is sent again when its first answer never arrived.
 * The lock makes two copies in flight take turns, so the second sees the first.
 */
export async function justCreated(
  tx: Pick<Db, "execute">,
  actor: Actor,
  table: PgTable & { createdAt: PgColumn },
  values: Record<string, unknown>,
): Promise<SQL | undefined> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`admin-create:${actor.id}`}, 0))`,
  );
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  return and(
    gt(table.createdAt, sql`statement_timestamp() - interval '15 minutes'`),
    ...Object.entries(values).map(([name, value]) =>
      value == null ? isNull(columns[name]!) : eq(columns[name]!, value),
    ),
  );
}

export const INVENTORY_READ_DB_TIMEOUT_MS = 2000;

export async function boundInventoryRead(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(
    sql`select set_config('lock_timeout', ${`${INVENTORY_READ_DB_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${INVENTORY_READ_DB_TIMEOUT_MS}ms`}, true)`,
  );
}

export class NotFoundError extends Error {
  constructor(readonly what: string) {
    super(`${what} not found`);
  }
}

const AUDIT_EXCLUDE = new Set(["discordEventId", "icsSequence"]);

export function dirty<T extends Record<string, unknown>>(
  before: T,
  after: Partial<T>,
): Record<string, { before: unknown; after: unknown }> {
  const out: Record<string, { before: unknown; after: unknown }> = {};
  for (const [k, v] of Object.entries(after)) {
    if (AUDIT_EXCLUDE.has(k)) continue;
    const b = before[k];
    const norm = (x: unknown) => (x instanceof Date ? x.toJSON() : (x ?? null));
    if (JSON.stringify(norm(b)) !== JSON.stringify(norm(v)))
      out[k] = { before: norm(b), after: norm(v) };
  }
  return out;
}

export async function audit(
  db: Pick<Db, "insert">,
  opts: {
    subjectType: string;
    subjectId: string;
    causerId: string | null;
    description: string;
    properties: Record<string, { before: unknown; after: unknown }>;
  },
): Promise<void> {
  await db.insert(activityLog).values({
    logName: "default",
    description: opts.description,
    subjectType: opts.subjectType,
    subjectId: opts.subjectId,
    causerId: opts.causerId,
    properties: opts.properties,
  });
}
