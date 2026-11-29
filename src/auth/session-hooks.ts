import type { Context } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import postgres from "postgres";
import { enableAuthStatus } from "../auth-status";
import { databaseOptions, databaseUrl } from "../db/connection";
import { upsertRosterUser } from "../db/roster";
import type { Env } from "../env";
import { issueSession as persistSession, storeForEnv } from "../http/session";
import { SESSION_COOKIE } from "../session-cookie";
import { hashToken, SESSION_TTL_SECONDS, type SessionStore, type Sql } from "../sessions";
import type { AuthHooks } from "./routes";

export const authHooks: AuthHooks = { storeFor, issueSession };

// Test seam for the roster write: tests inject a Sql double (`{...env, ROSTER_STORE: sql}`).
// Production bindings never set it.
type EnvWithRoster = Env & { ROSTER_STORE?: Sql };

// The cookie never carries identity claims. It carries a random token; the row
// in Postgres is the session. A stolen DB dump yields hashes, not logins, and
// rotation/revocation are a row delete, not waiting for a signature to expire.
//
// No DDL here (TOG-19721): web_sessions comes from the migrate workflow
// (drizzle/1022), so the runtime role stays read/write-only. A database that
// predates that migration surfaces as a query failure, like any other outage.
async function storeFor(c: Context<{ Bindings: Env }>): Promise<SessionStore> {
  return storeForEnv(c.env);
}

// Roster persistence shares storeFor's DB selection so signed-in profiles
// read the same users sign-in writes. Tests may inject ROSTER_STORE; no DB
// configuration means a no-op upsert so DB-free sign-in tests still work.
// No DDL here either (TOG-19721): the users table is drizzle/0000, owned by
// the migrate workflow.
function rosterSqlFor(c: Context<{ Bindings: Env }>): {
  sql: Sql | null;
  close?: () => Promise<void>;
} {
  const injected = (c.env as EnvWithRoster).ROSTER_STORE;
  if (injected) return { sql: injected };
  const url = databaseUrl(c.env);
  if (!url) return { sql: null };
  // Bare options: this client feeds upsertRosterUser only, whose
  // transaction already installs a tighter 500 ms SET LOCAL bound.
  const client = postgres(url, databaseOptions);
  return {
    sql: client as unknown as Sql,
    close: () => client.end({ timeout: 0 }),
  };
}

async function issueSession(
  c: Context<{ Bindings: Env }>,
  store: SessionStore,
  row: {
    userId: string;
    username: string;
    avatar: string | null;
    member: boolean;
    moderator: boolean;
  },
): Promise<void> {
  // N6 (TOG-9898): refresh the durable roster row on every sign-in — the
  // legacy updateOrCreate on the Discord id. The /join/callback reaches here
  // through its JoinSessionHooks, and the staging QA seam calls
  // this directly, so all three sign-in paths share this one write (QA writes
  // the roster deliberately: W7 profile reads depend on it). Never blocks
  // sign-in: a roster failure warns and the session still issues. This payload
  // carries no moderator field — `users` has no such column, and the flag is
  // recomputed from Discord role IDs into the session row only.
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
      // Dedicated optional client only: never close injected/shared or session
      // storage. SQL limits cancel backend work; end also settles pending I/O.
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
