import type postgres from "postgres";

type NonEmpty<Row> = readonly [Row, ...Row[]];
type Address = { memberId: string; expiresAt: Date | string };

/**
 * Seeds synthetic price alert addresses. Both lists are required: the same prune treats them
 * differently, so a fixture with only one kind hides what happens to the other.
 */
export async function seedAlertEmails(
  sql: postgres.ISql,
  rows: {
    confirmed: NonEmpty<Address & { confirmedAt: Date | string }>;
    unconfirmed: NonEmpty<Address>;
  },
): Promise<void> {
  if (!rows.confirmed?.length || !rows.unconfirmed?.length)
    throw new Error("Seed at least one confirmed and one unconfirmed alert address");
  const unconfirmed = rows.unconfirmed.map((row) => ({ ...row, confirmedAt: null }));
  for (const { memberId, confirmedAt, expiresAt } of [...rows.confirmed, ...unconfirmed])
    await sql`insert into member_alert_emails (member_id, address, confirmed_at, expires_at)
      values (${memberId}, ${`${memberId}@example.test`},
        ${confirmedAt && new Date(confirmedAt).toISOString()}, ${new Date(expiresAt).toISOString()})`;
}
