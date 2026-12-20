import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { Context } from "hono";
import { dbAndSessionFor, dbFor } from "../../../../src/admin/db";
import type { Db } from "../../../../src/db";
import type { CachedPublicReviews } from "../../../../src/games/game-page-cache";
import {
  gameReviewsEnabled,
  handleGameReviewRequest,
  reviewWriter,
} from "../../../../src/games/review-handler";
import { gameReviewStore, reviewSection } from "../../../../src/games/reviews";
import { storeForEnv } from "../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../src/http/signed-cookie";
import { SESSION_COOKIE } from "../../../../src/session-cookie";
import { refreshSessionRoles, roleRecheckConfigFor } from "../../../../src/session-role-refresh";
import {
  hashToken,
  isValidSessionToken,
  type SessionStore,
  sessionReadFacts,
} from "../../../../src/sessions";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../../../../src/throttle";

const sessionCookie = new Set([SESSION_COOKIE]);

export async function verifiedReviewSessionToken(request: Request): Promise<string | null> {
  const sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) return null;
  const wire = signedCookiePairs(request.headers.get("cookie"), sessionCookie);
  const token = await verifySignedCookie(wire.get(SESSION_COOKIE), sessionSecret);
  return isValidSessionToken(token) ? token : null;
}

async function reviewMemberWithToken(token: string, sessionStore?: SessionStore) {
  const store = sessionStore ?? (await storeForEnv(env));
  const tokenHash = await hashToken(token);
  let row;
  try {
    row = await store.get(tokenHash);
  } catch {
    return 503 as const;
  }
  if (!row) return 401 as const;
  const roleRecheck = roleRecheckConfigFor(env);
  if (roleRecheck) {
    const refreshed = await refreshSessionRoles(store, tokenHash, row, roleRecheck);
    if (!refreshed) return 401 as const;
    row = refreshed;
  }
  const facts = sessionReadFacts(row, tokenHash);
  const lineage = () => (facts ? Promise.resolve(facts.statusHash) : store.statusHash(tokenHash));
  return reviewWriter({ session: row, lineage });
}

async function reviewMember(request: Request, sessionStore?: SessionStore) {
  const token = await verifiedReviewSessionToken(request);
  if (!token) return 401 as const;
  return reviewMemberWithToken(token, sessionStore);
}

async function reviewStore() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Game review store unavailable");
  return gameReviewStore(db);
}

export async function gameReviewsFor(
  request: Request,
  slug: string,
  options: {
    db?: Db;
    sessionStore?: SessionStore;
    cachedPublic?: CachedPublicReviews | null;
    sessionToken?: string | null;
  } = {},
) {
  if (!gameReviewsEnabled(env)) return null;
  const token =
    options.sessionToken !== undefined
      ? options.sessionToken
      : await verifiedReviewSessionToken(request);
  if (options.cachedPublic) {
    if (!token) {
      return { ...options.cachedPublic, writer: false, own: null };
    }
    const pair =
      options.db && options.sessionStore
        ? { db: options.db, sessionStore: options.sessionStore }
        : await dbAndSessionFor({ env });
    const member = await reviewMemberWithToken(token, pair.sessionStore).catch(() => 503 as const);
    if (typeof member === "string") {
      if (!pair.db) throw new Error("Game review store unavailable");
      const own = await gameReviewStore(pair.db).ownReview(member, slug);
      return { ...options.cachedPublic, writer: true, own };
    }
    return { ...options.cachedPublic, writer: false, own: null };
  }
  const db = options.db ?? (await dbFor({ env }));
  if (!db) throw new Error("Game review store unavailable");
  const member = token
    ? await reviewMemberWithToken(token, options.sessionStore).catch(() => 503 as const)
    : (401 as const);
  return reviewSection(gameReviewStore(db), member, slug);
}

export function gameReviewEndpoint({ request }: Pick<RequestEvent, "request">) {
  return handleGameReviewRequest(request, env, {
    principal: () => reviewMember(request),
    store: reviewStore,
    limitRequest: () =>
      throttleGuard(new Context(request, { env }), "game-reviews", WRITE_THROTTLE_PER_MINUTE),
  });
}
