import { generateSignedCookie, getSignedCookie } from "hono/cookie";
import type { Context, Next } from "hono";
import postgres from "postgres";
import type { Env } from "../env";
import { databaseUnavailable, forbidden, notFoundHandler } from "../errors";
import { databaseOptions, databaseUrl, withPerRequestStatementBound } from "../db/connection";
import { bounceToLogin } from "../return-journey";
import { prepareAuthStatus } from "../auth-status";
import {
  createMemorySessionStore,
  createPostgresSessionStore,
  hashToken,
  isValidSessionToken,
  newSessionToken,
  SESSION_TTL_SECONDS,
  type DbSessionRow,
  type SessionStore,
  type Sql,
} from "../sessions";
import { refreshSessionRoles, roleRecheckConfigFor } from "../session-role-refresh";
import { dbFor } from "./db";
import { recordAccess } from "./store";
import { memberReadBoundary, type MemberRead } from "../member-reads";
import { SESSION_COOKIE } from "../session-cookie";

export type Actor = { id: string; username: string };

type EnvWithStore = Env & { SESSION_STORE?: SessionStore };

export async function sessionStoreFor(c: { env: Env }): Promise<SessionStore | null> {
  const injected = (c.env as EnvWithStore).SESSION_STORE;
  if (injected) return injected;
  const url = databaseUrl(c.env);
  if (!url) return null;
  const sql = postgres(url, databaseOptions) as unknown as Sql;
  return createPostgresSessionStore(withPerRequestStatementBound(sql));
}

export function memoryStoreForTests(): SessionStore {
  return createMemorySessionStore();
}

/**
 * Panel authorization: guest redirect → moderator 403 → handler →
 * access-log flush → no-store. The outer app enforces same-origin writes.
 *
 * Read routes declare only resource/action/route via `c.set("access", {...})`.
 * Observed keyed queries supply the subjects; unclassified reads/responses are
 * refused. Writes audit their changes (M7) in the store instead.
 */
export type AccessDecl = MemberRead;

export type AdminOverrides = { sessionStore?: SessionStore; db?: import("../db/index").Db };

export function adminGuard(overrides?: AdminOverrides | SessionStore, detachedReadRoute?: string) {
  return async (
    c: Context<{ Bindings: Env; Variables: { adminActor: Actor; access: AccessDecl } }>,
    next: Next,
  ) => {
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
    const token = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE);
    if (!isValidSessionToken(token)) return bounceToLogin(c);

    const isStore = (o: unknown): o is SessionStore =>
      typeof o === "object" && o !== null && "get" in o && "create" in o;
    const sessionOverride = isStore(overrides) ? overrides : overrides?.sessionStore;
    const dbOverride = isStore(overrides) ? undefined : overrides?.db;

    let actor: Actor | null = null;
    let actorRow: DbSessionRow | null = null;
    let expiredGuest = false;
    let attachStatus: (() => void) | null = null;
    let rotatedSession: {
      store: SessionStore;
      tokenHash: string;
      sessionCookie: string;
    } | null = null;
    try {
      const resolved = sessionOverride ?? (await sessionStoreFor(c));
      if (!resolved) throw new Error("admin needs a session store; refusing to decide without one");
      const tokenHash = await hashToken(token);
      const storedRow = await resolved.get(tokenHash);
      const row = storedRow
        ? await refreshSessionRoles(resolved, tokenHash, storedRow, roleRecheckConfigFor(c.env))
        : null;
      if (row?.moderator) {
        actor = { id: row.userId, username: row.username };
        actorRow = row;
      } else if (!row) expiredGuest = true;
      if (actor && actorRow && c.req.method === "GET") {
        const statusKey = await resolved.statusHash(tokenHash);
        if (statusKey) {
          const replacement = newSessionToken();
          const replacementHash = await hashToken(replacement);
          const rotated = await resolved.rotate(tokenHash, {
            tokenHash: replacementHash,
            userId: actorRow.userId,
            username: actorRow.username,
            avatar: actorRow.avatar,
            member: actorRow.member,
            moderator: actorRow.moderator,
            expiresAt,
          });
          if (!rotated) {
            const graceRow = await resolved.get(tokenHash);
            if (!graceRow) return bounceToLogin(c);
            actorRow = graceRow;
            if (graceRow.moderator) actor = { id: graceRow.userId, username: graceRow.username };
            else actor = null;
          } else {
            attachStatus = await prepareAuthStatus(c, resolved, replacementHash, statusKey);
            const sessionCookie = await generateSignedCookie(
              SESSION_COOKIE,
              replacement,
              c.env.SESSION_SECRET,
              {
                path: "/",
                secure: true,
                httpOnly: true,
                sameSite: "Lax",
                maxAge: SESSION_TTL_SECONDS,
              },
            );
            rotatedSession = { store: resolved, tokenHash: replacementHash, sessionCookie };
          }
        }
      }
    } catch (err) {
      console.error("admin guard could not resolve the session; refusing.", {
        exception: err instanceof Error ? err.name : "unknown",
      });
      return databaseUnavailable(c);
    }
    if (!actor) {
      if (expiredGuest) return bounceToLogin(c);
      return forbidden(c);
    }
    c.set("adminActor", actor);

    if (c.req.method === "GET" || c.req.method === "HEAD") {
      await memberReadBoundary(
        c,
        () => {
          const declared = c.get("access");
          return declared ? { ...declared, viewer: actor!.id } : undefined;
        },
        async (entry) => {
          const db = dbOverride ?? (await dbFor(c));
          if (!db) throw new Error("Admin audit database unavailable");
          return recordAccess(db, entry);
        },
        async () => {
          if (detachedReadRoute || c.req.matchedRoutes.length > 1) await next();
          // Only this guard matched. Render here: Hono's single-middleware path
          // otherwise reassigns/clones a finalized not-found buffer after next().
          else await notFoundHandler(c);
        },
        databaseUnavailable,
        detachedReadRoute,
      );
      if (rotatedSession) {
        try {
          if (
            (await rotatedSession.store.get(rotatedSession.tokenHash)) &&
            (await rotatedSession.store.statusHash(rotatedSession.tokenHash))
          ) {
            c.header("set-cookie", rotatedSession.sessionCookie, { append: true });
            if (c.res.status === 200 && c.res.headers.get("content-type")?.includes("text/html")) {
              attachStatus?.();
            }
          }
        } catch (err) {
          console.error("admin guard could not revalidate the session; refusing.", {
            exception: err instanceof Error ? err.name : "unknown",
          });
          c.res = await databaseUnavailable(c);
          return c.res;
        }
      }
    } else {
      await next();
    }
    const downstream = c.res.headers.get("cache-control");
    const keepsNoStore =
      !!downstream &&
      downstream
        .toLowerCase()
        .split(",")
        .some((part) => part.trim() === "no-store");
    if (!keepsNoStore) {
      c.header("cache-control", "private, no-store");
    }
  };
}
