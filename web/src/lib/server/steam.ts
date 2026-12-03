import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../src/admin/db";
import { publicRateLimitResponse } from "../../../../src/error-responses";
import { storeForEnv } from "../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../src/http/signed-cookie";
import { resolveRequestSession } from "../../../../src/kit-session";
import { SESSION_COOKIE } from "../../../../src/session-cookie";
import { roleRecheckConfigFor } from "../../../../src/session-role-refresh";
import { hashToken, isValidSessionToken } from "../../../../src/sessions";
import { handleSteamRequest } from "../../../../src/steam/handler";
import { steamStore } from "../../../../src/steam/store";
import { steamManualSyncThrottle } from "../../../../src/steam/sync";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle } from "../../../../src/throttle";

const sessionCookie = new Set([SESSION_COOKIE]);

export function steamEndpoint(action: Parameters<typeof handleSteamRequest>[0]) {
  return ({ request }: Pick<RequestEvent, "request">) =>
    handleSteamRequest(action, request, env, {
      principal: async () => {
        const sessionSecret = env.SESSION_SECRET;
        const wire = signedCookiePairs(request.headers.get("cookie"), sessionCookie).get(
          SESSION_COOKIE,
        );
        const token = await verifySignedCookie(wire, sessionSecret);
        if (!isValidSessionToken(token)) return 401;
        const store = await storeForEnv(env);
        const auth = await resolveRequestSession(request, {
          sessionSecret,
          store,
          roleRecheck: roleRecheckConfigFor(env),
        });
        if (auth.status === "unknown") return 503;
        if (auth.status !== "authenticated" || !auth.session) return 401;
        if (!auth.session.member && action !== "unlink") return 403;
        const lineage = await store.statusHash(await hashToken(token));
        if (!lineage) return 401;
        return { memberId: auth.session.userId, lineage, isActive: () => store.isActive(lineage) };
      },
      store: async () => {
        const db = await dbFor({ env });
        if (!db) throw new Error("Steam store unavailable");
        return steamStore(db);
      },
      limitRequest: async (memberId) => {
        // Same branded 429 as the Hono helper: no request ID was ever attached.
        const refuse = (retryAfter: number) =>
          publicRateLimitResponse(request, env.DISCORD_INVITE_URL, undefined, retryAfter);
        const name = action === "login" ? "steam-login" : "steam-sync";
        const client = await checkRequestThrottle(request, env, name, AUTH_THROTTLE_PER_MINUTE);
        if (client.limited) return refuse(client.retryAfter);
        if (action === "login") return null;
        const verdict = await steamManualSyncThrottle(request, env, memberId);
        return verdict.limited ? refuse(verdict.retryAfter) : null;
      },
    });
}
