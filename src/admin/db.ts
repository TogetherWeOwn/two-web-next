import { drizzle } from "drizzle-orm/postgres-js";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import {
  databaseOptions,
  databaseUrl,
  installPerRequestStatementBound,
  withPerRequestStatementBound,
} from "../db/connection";
import * as adminSchema from "../db/admin-schema";
import * as baseSchema from "../db/schema";
import type { Env } from "../env";
import { storeForEnv } from "../http/session";
import { createPostgresSessionStore, type SessionStore, type Sql } from "../sessions";

export type EnvWithAdminDb = Env & { ADMIN_DB?: Db; SESSION_STORE?: SessionStore };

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

export async function dbAndSessionFor(c: {
  env: Env;
}): Promise<{ db: Db | null; sessionStore: SessionStore }> {
  const extended = c.env as EnvWithAdminDb;
  if (extended.ADMIN_DB || extended.SESSION_STORE) {
    const [db, sessionStore] = await Promise.all([dbFor(c), storeForEnv(c.env)]);
    return { db, sessionStore };
  }
  const url = databaseUrl(c.env);
  if (!url) return { db: null, sessionStore: await storeForEnv(c.env) };
  const { default: postgres } = await import("postgres");
  const raw = postgres(url, databaseOptions);
  const sessionStore = createPostgresSessionStore(
    withPerRequestStatementBound(raw as unknown as Sql),
  );
  const bound = installPerRequestStatementBound(raw, { groupReads: true });
  const db = memberReadDb(drizzle(bound, { schema: { ...baseSchema, ...adminSchema } }));
  return { db, sessionStore };
}
