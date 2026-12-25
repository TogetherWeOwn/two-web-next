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

export async function storeForEnv(env: Env): Promise<SessionStore> {
  return (await persistentSessionStore(env)) ?? createMemorySessionStore();
}

// Protected routes must refuse a missing store, even when given a signed token.
export async function persistentSessionStore(env: Env): Promise<SessionStore | null> {
  const injected = (env as EnvWithStore).SESSION_STORE;
  if (injected) return injected;
  const url = databaseUrl(env);
  if (!url) return null;
  // Short-lived per-request client; Hyperdrive pools underneath in the Worker.
  // Keep it alive while the store uses it; idle_timeout closes idle sockets.
  const sql = postgres(url, databaseOptions) as unknown as Sql;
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

export async function readProtectedSession(
  request: Request,
  env: Env,
  mode: "member" | "moderator" | false,
) {
  const token = await readSignedSessionToken(request, env.SESSION_SECRET);
  return readSession(
    token,
    env,
    async () => {
      const store = await persistentSessionStore(env);
      if (!store) throw new Error("Missing session store");
      return store;
    },
    mode,
  );
}

export async function readSession(
  token: unknown,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  mode: SessionReadMode | "member" | "moderator",
): Promise<SessionRead | null> {
  if (!isValidSessionToken(token)) return null;
  const store = await storeFor();
  const tokenHash = await hashToken(token);
  const storedRow = await store.get(tokenHash);
  if (!storedRow) return null;
  if (typeof mode === "object" && storedRow.userId !== mode.currentMemberId) return null;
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
  if (!mode || (typeof mode === "string" && !row[mode])) return { store, row, renewal: null };

  const facts = sessionReadFacts(storedRow, tokenHash);
  // The protected gates rotate only a current bearer with the required role.
  // A concurrent request may have retired it during the role check.
  const statusKey =
    facts && typeof mode !== "string" ? facts.statusHash : await store.statusHash(tokenHash);
  if (typeof mode === "string" && !statusKey) return { store, row, renewal: null };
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
