import { drizzle } from "drizzle-orm/postgres-js";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { databaseOptions, databaseUrl, installPerRequestStatementBound } from "../db/connection";
import * as adminSchema from "../db/admin-schema";
import * as baseSchema from "../db/schema";
import type { Env } from "../env";

export type EnvWithAdminDb = Env & { ADMIN_DB?: Db };

// Takes { env } rather than a hono Context so route contexts with extra
// Variables stay assignable (hono's Context is invariant over Variables).
export async function dbFor(c: { env: Env }): Promise<Db | null> {
  const injected = (c.env as EnvWithAdminDb).ADMIN_DB;
  if (injected) return memberReadDb(injected);
  const url = databaseUrl(c.env);
  if (!url) return null;
  const { default: postgres } = await import("postgres");
  const client = installPerRequestStatementBound(postgres(url, databaseOptions), {
    groupReads: true,
  });
  return memberReadDb(drizzle(client, { schema: { ...baseSchema, ...adminSchema } }));
}
