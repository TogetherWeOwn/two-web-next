import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { Context } from "hono";
import { dbFor } from "../../../../src/admin/db";
import {
  gameReviewsEnabled,
  handleGameReviewRequest,
  reviewWriter,
} from "../../../../src/games/review-handler";
import { gameReviewStore, reviewSection } from "../../../../src/games/reviews";
import { storeForEnv } from "../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../src/http/signed-cookie";
import { resolveRequestSession } from "../../../../src/kit-session";
import { SESSION_COOKIE } from "../../../../src/session-cookie";
import { roleRecheckConfigFor } from "../../../../src/session-role-refresh";
import { hashToken, isValidSessionToken } from "../../../../src/sessions";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../../../../src/throttle";

const sessionCookie = new Set([SESSION_COOKIE]);

// Mirrors the Steam writes: a grace-window predecessor cookie has no status key.
async function reviewMember(request: Request) {
  const sessionSecret = env.SESSION_SECRET;
  const wire = signedCookiePairs(request.headers.get("cookie"), sessionCookie);
  const token = await verifySignedCookie(wire.get(SESSION_COOKIE), sessionSecret);
  if (!isValidSessionToken(token)) return 401;
  const store = await storeForEnv(env);
  const roleRecheck = roleRecheckConfigFor(env);
  const auth = await resolveRequestSession(request, { sessionSecret, store, roleRecheck });
  if (auth.status === "unknown") return 503;
  if (auth.status !== "authenticated" || !auth.session) return 401;
  const lineage = async () => store.statusHash(await hashToken(token));
  return reviewWriter({ session: auth.session, lineage });
}

async function reviewStore() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Game review store unavailable");
  return gameReviewStore(db);
}

/** Reviews for /games/<slug>, or null with the flag off. */
export async function gameReviewsFor(request: Request, slug: string) {
  if (!gameReviewsEnabled(env)) return null;
  // A failed session read hides the private review and form but keeps the public page.
  const member = await reviewMember(request).catch(() => 503 as const);
  return reviewSection(await reviewStore(), member, slug);
}

export function gameReviewEndpoint({ request }: Pick<RequestEvent, "request">) {
  return handleGameReviewRequest(request, env, {
    principal: () => reviewMember(request),
    store: reviewStore,
    limitRequest: () =>
      throttleGuard(new Context(request, { env }), "game-reviews", WRITE_THROTTLE_PER_MINUTE),
  });
}
