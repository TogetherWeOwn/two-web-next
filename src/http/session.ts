import postgres from "postgres";
import { databaseOptions, databaseUrl, withPerRequestStatementBound } from "../db/connection";
import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { SESSION_COOKIE } from "../session-cookie";
import { refreshSessionRoles, roleRecheckConfigFor } from "../session-role-refresh";
import {
  createMemorySessionStore,
  createPostgresSessionStore,
  type DbSessionRow,
  hashToken,
  isValidSessionToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
  type SessionStore,
  type Sql,
  sessionReadFacts,
} from "../sessions";
import { readSignedCookie } from "./signed-cookie";

type EnvWithStore = Env & { SESSION_STORE?: SessionStore };

// Shared with the Kit hook: the same DB selection Hono uses, so
// Kit reads the sessions Hono writes. Same lifecycle too — a short-lived
// per-request client, Hyperdrive pooling underneath, idle_timeout reaping.
export async function storeForEnv(env: Env): Promise<SessionStore> {
  const injected = (env as EnvWithStore).SESSION_STORE;
  if (injected) return injected;
  const url = databaseUrl(env);
  if (!url) return createMemorySessionStore();
  // Short-lived per-request client; Hyperdrive pools underneath in the Worker.
  // Keep it alive while the store uses it; idle_timeout closes idle sockets.
  const sql = postgres(url, databaseOptions) as unknown as Sql;
  // Per-request statement bound (SET LOCAL in a short transaction per
  // statement): a stuck session lookup cancels into the existing outage
  // handling instead of wedging the request. Journeys share the adapter, so
  // the OAuth consume path is bounded the same way.
  return createPostgresSessionStore(withPerRequestStatementBound(sql));
}

const freshLoginChains = new Map<string, Promise<void>>();

export const FRESH_LOGIN_LOCK_WAIT_MS = 10_000;

export async function withFreshLoginUserLock<T>(
  userId: string,
  fn: () => Promise<T>,
  waitMs = FRESH_LOGIN_LOCK_WAIT_MS,
): Promise<T> {
  const prev = freshLoginChains.get(userId) ?? Promise.resolve();
  let releaseTail!: () => void;
  const tail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const cur = prev.then(() => tail);
  freshLoginChains.set(userId, cur);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prev,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  try {
    return await fn();
  } finally {
    releaseTail();
    if (freshLoginChains.get(userId) === cur) freshLoginChains.delete(userId);
  }
}

export async function issueSession(
  store: SessionStore,
  row: DbSessionRow,
  {
    readPriorToken,
    warnSweepFailure,
  }: {
    readPriorToken: () => Promise<unknown>;
    warnSweepFailure: (error: unknown) => void;
  },
): Promise<string> {
  const token = newSessionToken();
  const tokenHash = await hashToken(token);
  const replacement = {
    tokenHash,
    ...row,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
  };
  const prior = await readPriorToken();
  const priorHash = isValidSessionToken(prior) ? await hashToken(prior) : null;
  // Serialize the insert+sweep per user (see withFreshLoginUserLock): the
  // second overlapping issuance waits for the first to finish, so the final
  // state equals a serialized order — newest live, previous revoked. The wait
  // is bounded: a holder stuck past FRESH_LOGIN_LOCK_WAIT_MS (for example a
  // disconnect-cancelled callback that never settles its tail) no longer wedges
  // later logins; the overlap stays fail-closed. A sweep failure still
  // completes sign-in (fail-open wins over strict newest-wins: both stay live
  // rather than failing the login). A degenerate empty user id runs unlocked;
  // Discord ids are never empty.
  const runLocked =
    typeof row.userId === "string" && row.userId
      ? (fn: () => Promise<void>) => withFreshLoginUserLock(row.userId, fn)
      : (fn: () => Promise<void>) => fn();
  await runLocked(async () => {
    if (priorHash) {
      await store.replace(priorHash, replacement);
    } else {
      await store.create(replacement);
    }
    try {
      await store.revokeUserSessions(row.userId, tokenHash);
    } catch (err) {
      warnSweepFailure(err);
    }
  });
  return token;
}

type SessionRead = {
  store: SessionStore;
  row: DbSessionRow;
  renewal: { replacement: string; statusKey: string | null } | null;
};

export type SessionReadMode = boolean | { currentMemberId: string; requireFreshRoles?: true };

/** Read the session bearer with Hono's getSignedCookie first-pair and signature semantics. */
export async function readSignedSessionToken(request: Request, secret: string) {
  return readSignedCookie(request, SESSION_COOKIE, secret);
}

export async function readSignedSession(request: Request, env: Env, mode: SessionReadMode) {
  const signed = await readSignedSessionToken(request, env.SESSION_SECRET);
  return readSession(signed, env, () => storeForEnv(env), mode);
}

export async function readSession(
  token: unknown,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  mode: SessionReadMode,
): Promise<SessionRead | null> {
  if (!isValidSessionToken(token)) return null;
  const store = await storeFor();
  const tokenHash = await hashToken(token);
  const storedRow = await store.get(tokenHash);
  if (!storedRow) return null;
  // A dedicated write principal must match before any Discord role lookup.
  if (typeof mode === "object" && storedRow.userId !== mode.currentMemberId) return null;
  // Mid-session role recheck: bits older than the cadence re-derive from
  // Discord before they authorize (src/session-role-refresh.ts). A row that
  // stopped being live during the refresh reads as no session.
  const requireFreshRoles = typeof mode === "object" && mode.requireFreshRoles;
  const row = requireFreshRoles
    ? storedRow
    : await refreshSessionRoles(store, tokenHash, storedRow, roleRecheckConfigFor(env));
  if (!row) return null;
  if (typeof mode === "object") {
    if (!row.member || row.userId !== mode.currentMemberId) return null;
    const live = await store.getLive(
      tokenHash,
      requireFreshRoles ? { requireFreshRoles } : undefined,
    );
    if (!live?.member || live.userId !== mode.currentMemberId) return null;
    return { store, row, renewal: null };
  }
  // Abortable calendar fragments validate expiry/revocation but must not delete
  // the browser's current token: an aborted response cannot deliver a replacement.
  if (!mode) return { store, row, renewal: null };

  const facts = sessionReadFacts(storedRow, tokenHash);
  const statusKey = facts ? facts.statusHash : await store.statusHash(tokenHash);
  const replacement = newSessionToken();
  let rotated: boolean;
  try {
    rotated = await store.rotate(await hashToken(token), {
      tokenHash: await hashToken(replacement),
      ...row,
      expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
    });
  } catch (err) {
    if (isDatabaseUnavailable(err)) throw err;
    throw new Error("Session rotation unavailable");
  }
  if (!rotated) {
    const graceRow = await store.get(await hashToken(token));
    return graceRow ? { store, row: graceRow, renewal: null } : null;
  }
  return { store, row, renewal: { replacement, statusKey } };
}
