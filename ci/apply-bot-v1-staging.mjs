import { readFile } from "node:fs/promises";
import { migrationClient, migrationConfig, safeMigrationError } from "./db-migrate.mjs";

async function expectDenied(tx, statement) {
  try {
    await tx.savepoint((savepoint) => savepoint.unsafe(statement));
  } catch (error) {
    if (error?.code === "42501") return;
    throw error;
  }
  throw new Error("Reader unexpectedly performed a forbidden operation");
}

async function verifyReader(client) {
  const proofComplete = new Error("Roll back the verification transaction");
  try {
    await client.begin(async (tx) => {
      const [role] = await tx`SELECT pg_has_role(current_user, 'two_bot_reader', 'SET') AS can_set`;
      // Postgres can grant the role creator ADMIN without SET. This temporary
      // membership is rolled back even when all verification succeeds.
      if (!role?.can_set) await tx`GRANT two_bot_reader TO CURRENT_USER WITH SET TRUE`;
      await tx`SET LOCAL ROLE two_bot_reader`;
      await tx`SELECT discord_user_id, steam_id64, linked_at, profile_public, last_synced_at
        FROM bot_v1.member_steam_link LIMIT 0`;
      await tx`SELECT discord_user_id, app_id, playtime_forever_min, playtime_2w_min, last_played_at
        FROM bot_v1.member_steam_games LIMIT 0`;
      const [meta] = await tx`SELECT version, applied_at FROM bot_v1.contract_meta`;
      if (meta?.version !== "bot_v1" || !meta.applied_at)
        throw new Error("Contract metadata was missing");
      await expectDenied(tx, "SELECT * FROM public.users LIMIT 0");
      await expectDenied(tx, "SELECT * FROM public.member_steam_links LIMIT 0");
      await expectDenied(tx, "SELECT * FROM public.member_steam_games LIMIT 0");
      await expectDenied(tx, "SELECT * FROM bot_v1._contract_state LIMIT 0");
      await expectDenied(tx, "UPDATE bot_v1.contract_meta SET applied_at = now() WHERE false");
      throw proofComplete;
    });
  } catch (error) {
    if (error !== proofComplete) throw error;
  }
}

async function main(env) {
  if (env.MIGRATION_TARGET !== "staging") throw new Error("Expected the staging migration target");
  const config = migrationConfig(env);
  const sql = await readFile(new URL("../sql/bot_v1.sql", import.meta.url), "utf8");
  const client = migrationClient(config);
  try {
    await client.unsafe(sql).simple();
    await verifyReader(client);
    console.log(
      "bot_v1 staging verification passed: views readable, base tables and writes denied.",
    );
  } finally {
    await client.end({ timeout: 1 });
  }
}

main(process.env).catch((error) => {
  console.error(safeMigrationError(error));
  process.exitCode = 1;
});
