import postgres from "postgres";
import { closeClientOrThrow, databaseOptions, databaseUrl } from "../db/connection";
import { rosterUserExists, upsertRosterUser } from "../db/roster";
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

function rosterSqlFor(env: Env): { sql: Sql | null; close?: () => Promise<void> } {
  const injected = (env as EnvWithRoster).ROSTER_STORE;
  if (injected) return { sql: injected };
  const url = databaseUrl(env);
  if (!url) return { sql: null };
  const client = postgres(url, databaseOptions);
  return {
    sql: client as unknown as Sql,
    close: () => closeClientOrThrow(client, 0),
  };
}

/** Whether this Discord user has signed in before. The answer decides if they see /join first. */
export async function hasAccount(env: Env, userId: string): Promise<boolean> {
  const roster = rosterSqlFor(env);
  try {
    return await rosterUserExists(roster.sql, userId);
  } finally {
    await roster.close?.().catch(() => undefined);
  }
}

export async function issueLoginSession(
  { request, env, requestId, appendCookie }: LoginSessionIo,
  store: SessionStore,
  row: DbSessionRow,
  savedMember: boolean | null = row.member,
): Promise<boolean> {
  try {
    const roster = rosterSqlFor(env);
    try {
      await upsertRosterUser(roster.sql, {
        id: row.userId,
        username: row.username,
        avatar: row.avatar,
        member: savedMember,
      });
    } finally {
      await roster.close?.();
    }
  } catch (err) {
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
