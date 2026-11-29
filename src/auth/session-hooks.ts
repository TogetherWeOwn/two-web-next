import type { Context } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import postgres from "postgres";
import { enableAuthStatus } from "../auth-status";
import { databaseOptions, databaseUrl } from "../db/connection";
import { upsertRosterUser } from "../db/roster";
import type { Env } from "../env";
import { issueSession as persistSession, storeForEnv } from "../http/session";
import { SESSION_COOKIE } from "../session-cookie";
import {
  type DbSessionRow,
  hashToken,
  SESSION_TTL_SECONDS,
  type SessionStore,
  type Sql,
} from "../sessions";
import type { AuthHooks } from "./routes";

export const storeFor: AuthHooks["storeFor"] = (c) => storeForEnv(c.env);
export const authHooks: AuthHooks = { storeFor, issueSession };

type EnvWithRoster = Env & { ROSTER_STORE?: Sql };

// The roster uses the same database selection as session storage.
function rosterSqlFor(c: Context<{ Bindings: Env }>): {
  sql: Sql | null;
  close?: () => Promise<void>;
} {
  const injected = (c.env as EnvWithRoster).ROSTER_STORE;
  if (injected) return { sql: injected };
  const url = databaseUrl(c.env);
  if (!url) return { sql: null };
  // upsertRosterUser sets a tighter 500 ms transaction-local bound.
  const client = postgres(url, databaseOptions);
  return {
    sql: client as unknown as Sql,
    close: () => client.end({ timeout: 0 }),
  };
}

export async function issueSession(
  c: Context<{ Bindings: Env }>,
  store: SessionStore,
  row: DbSessionRow,
): Promise<void> {
  // Discord, Join and QA all refresh the roster before issuing a session.
  // A roster outage leaves sign-in available, with roles scoped to the session.
  try {
    const roster = rosterSqlFor(c);
    try {
      await upsertRosterUser(roster.sql, {
        id: row.userId,
        username: row.username,
        avatar: row.avatar,
        member: row.member,
      });
    } finally {
      // Only close the dedicated client.
      await roster.close?.();
    }
  } catch (err) {
    // Driver messages can carry DSN fragments; the class name is the whole story here.
    console.warn("roster upsert failed", {
      request_id: c.get("requestId"),
      exception: (err as Error)?.constructor?.name ?? "unknown",
    });
  }
  const token = await persistSession(store, row, {
    readPriorToken: () => getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE),
    warnSweepFailure: (err) => {
      console.warn("prior session sweep failed", {
        request_id: c.get("requestId"),
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    },
  });
  await setSignedCookie(c, SESSION_COOKIE, token, c.env.SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_SECONDS,
  });
  await enableAuthStatus(c, store, await hashToken(token));
}
