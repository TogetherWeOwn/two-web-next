import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { timingSafeEqualHex } from "../agent-events/payload";
import { hmacSha256Hex } from "../bot/signer";
import type { Db } from "../db";
import { memberAlertEmails as emails, memberGameLists as lists } from "../db/schema";
import { keyedMemberRead } from "../member-reads";

type Purpose = "confirm" | "unsubscribe";
const sevenDaysMs = 7 * 86_400_000;
const tokenShape = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.(0|\d{13})\.([0-9a-f]{64})$/;
const sign = (secret: string, purpose: Purpose, id: string, expiry: number) =>
  hmacSha256Hex(secret, `two:price-alert-email:v1:${purpose}:${id}:${expiry}`);

/** The token carries only a random registration ID. Zero is reserved for unsubscribe. */
export async function alertEmailToken(secret: string, id: string, expires?: Date) {
  const expiry = expires?.getTime() ?? 0;
  const mac = await sign(secret, expires ? "confirm" : "unsubscribe", id, expiry);
  return `${id}.${expiry}.${mac}`;
}

export async function openAlertEmailToken(
  secret: string,
  purpose: Purpose,
  token: string,
  now = Date.now(),
) {
  const match = tokenShape.exec(token);
  if (!match || secret.length < 32) return null;
  const [, id, wireExpiry, mac] = match;
  if (!id || !mac) return null;
  const expiry = Number(wireExpiry);
  if (purpose === "confirm" ? expiry <= now || expiry - now > sevenDaysMs : expiry !== 0)
    return null;
  return timingSafeEqualHex(mac, await sign(secret, purpose, id, expiry)) ? id : null;
}

// postgres.js errors may contain the bound recipient address.
async function privateQuery<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new Error("Price alert email store failed");
  }
}

function clearEmailAlerts(db: Pick<Db, "execute">, memberId: string) {
  return db.execute(sql`
    UPDATE ${lists} SET alert_email = false,
      alert_below_cents = CASE WHEN alert_discord THEN alert_below_cents END,
      alert_set_at = CASE WHEN alert_discord THEN alert_set_at END
    WHERE member_id = ${memberId} AND alert_email`);
}

export async function alertEmailTablePresent(db: Pick<Db, "execute">) {
  const [row] = await db.execute<{ present: boolean }>(sql`
    SELECT pg_catalog.to_regclass('member_alert_emails') IS NOT NULL AS present`);
  return row?.present === true;
}

export function alertEmailStore(db: Db) {
  return {
    async status(memberId: string) {
      try {
        const [row] = await keyedMemberRead(() =>
          db
            .select({ memberId: emails.memberId, confirmedAt: emails.confirmedAt })
            .from(emails)
            .where(
              and(
                eq(emails.memberId, memberId),
                sql`(${emails.confirmedAt} IS NOT NULL OR ${emails.expiresAt} > statement_timestamp())`,
              ),
            ),
        );
        return row ? (row.confirmedAt ? "confirmed" : "pending") : "off";
      } catch (error) {
        // A pre-1055 schema supports game lists but cannot hold a registration.
        const failure = error as { code?: string; cause?: { code?: string } } | undefined;
        if (failure?.code === "42P01" || failure?.cause?.code === "42P01") return "unavailable";
        throw new Error("Price alert email store failed");
      }
    },
    async request(memberId: string, address: string) {
      const expiresAt = sql`clock_timestamp() + interval '168 hours'`;
      const samePending = sql`${emails.address} = ${address} AND ${emails.expiresAt} > statement_timestamp()`;
      return privateQuery(() =>
        db.transaction(async (tx) => {
          const [row] = await tx
            .insert(emails)
            .values({ memberId, address, expiresAt })
            .onConflictDoUpdate({
              target: emails.memberId,
              // A resend keeps the original deadline. A different address gets
              // a new registration, invalidating the old links.
              setWhere: isNull(emails.confirmedAt),
              set: {
                id: sql`CASE WHEN ${samePending} THEN ${emails.id} ELSE gen_random_uuid() END`,
                address,
                expiresAt: sql`CASE WHEN ${samePending} THEN ${emails.expiresAt} ELSE ${expiresAt} END`,
              },
            })
            .returning({ id: emails.id, expiresAt: emails.expiresAt });
          if (!row) return null;
          // Existing dormant email selections were made without a confirmed address.
          await clearEmailAlerts(tx, memberId);
          return row;
        }),
      );
    },
    async confirm(id: string) {
      const rows = await privateQuery(() =>
        db
          .update(emails)
          .set({ confirmedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(emails.id, id),
              isNull(emails.confirmedAt),
              gt(emails.expiresAt, sql`clock_timestamp()`),
            ),
          )
          .returning({ id: emails.id }),
      );
      return rows.length === 1;
    },
    async stop(owner: { memberId: string } | { id: string }) {
      return privateQuery(() =>
        db.transaction(async (tx) => {
          const [row] = await tx
            .delete(emails)
            .where("id" in owner ? eq(emails.id, owner.id) : eq(emails.memberId, owner.memberId))
            .returning({ memberId: emails.memberId });
          if (!row) return false;
          await clearEmailAlerts(tx, row.memberId);
          return true;
        }),
      );
    },
  };
}
