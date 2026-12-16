// Prints how many unconfirmed alert addresses were already overdue at the last
// 00:00 UTC. One number and no member data. Read-only, on the pinned production
// database of the deploy. jobs-handover.mjs runs it.

import { pathToFileURL } from "node:url";
import { assertProductionIdentity, migrationClient, migrationConfig } from "./db-migrate.mjs";

export async function overdueAddresses(client) {
  const [{ overdue }] = await client`SELECT count(*)::int AS overdue FROM member_alert_emails
    WHERE confirmed_at IS NULL
      AND expires_at <= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
  return overdue;
}

async function main() {
  const config = migrationConfig({ ...process.env, MIGRATION_TARGET: "production" });
  const client = migrationClient(config, { readOnly: true });
  try {
    await assertProductionIdentity(client, config);
    console.log(await overdueAddresses(client));
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
