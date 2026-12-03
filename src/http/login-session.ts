import postgres from "postgres";
import { databaseOptions, databaseUrl } from "../db/connection";
import { upsertRosterUser } from "../db/roster";
import type { Env } from "../env";
import { SESSION_COOKIE } from "../session-cookie";
import {
  type DbSessionRow,
  hashToken,
  SESSION_TTL_SECONDS,
  type SessionStore,
  type Sql,
} from "../sessions";
import { AUTH_STATUS_COOKIE } from "./auth-status";
import { issueSession, readSignedSessionToken } from "./session";
import { signedCookieHeader } from "./signed-cookie";

type EnvWithRoster = Env & { ROSTER_STORE?: Sql };

/** Request-side inputs for a login issuance. `appendCookie` receives each
 * Set-Cookie line as soon as it is signed: session first, then auth status. */
export type LoginSessionIo = {
  request: Request;
  env: Env;
  requestId?: string;
  appendCookie: (line: string) => void;
};

// The roster uses the same database selection as session storage.
function rosterSqlFor(env: Env): { sql: Sql | null; close?: () => Promise<void> } {
  const injected = (env as EnvWithRoster).ROSTER_STORE;
  if (injected) return { sql: injected };
  const url = databaseUrl(env);
  if (!url) return { sql: null };
  // upsertRosterUser sets a tighter 500 ms transaction-local bound.
  const client = postgres(url, databaseOptions);
  return {
    sql: client as unknown as Sql,
    close: () => client.end({ timeout: 0 }),
  };
}

/** Refresh the roster, rotate the login session and emit its cookies.
 * Resolves true when the auth-status probe cookie was emitted. */
export async function issueLoginSession(
  { request, env, requestId, appendCookie }: LoginSessionIo,
  store: SessionStore,
  row: DbSessionRow,
): Promise<boolean> {
  // Discord, Join and QA all refresh the roster before issuing a session.
  // A roster outage leaves sign-in available, with roles scoped to the session.
  try {
    const roster = rosterSqlFor(env);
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
      request_id: requestId,
      exception: (err as Error)?.constructor?.name ?? "unknown",
    });
  }
  const token = await issueSession(store, row, {
    readPriorToken: () => readSignedSessionToken(request, env.SESSION_SECRET),
    warnSweepFailure: (err) => {
      console.warn("prior session sweep failed", {
        request_id: requestId,
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    },
  });
  appendCookie(
    await signedCookieHeader(SESSION_COOKIE, token, env.SESSION_SECRET, SESSION_TTL_SECONDS),
  );
  const statusKey = await store.statusHash(await hashToken(token));
  if (!statusKey) return false;
  appendCookie(
    await signedCookieHeader(
      AUTH_STATUS_COOKIE,
      statusKey,
      env.SESSION_SECRET,
      SESSION_TTL_SECONDS,
    ),
  );
  return true;
}
