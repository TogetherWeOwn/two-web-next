import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../src/admin/db";
import { publicRateLimitResponse } from "../../../../../src/error-responses";
import { accountGameLists, alertTracked } from "../../../../../src/games/account-lists";
import { handleAccountGameList } from "../../../../../src/games/account-list-route";
import { alertEmailStore, alertEmailTablePresent } from "../../../../../src/games/alert-email";
import {
  alertEmailEnabled,
  sendAlertEmailConfirmation,
} from "../../../../../src/games/alert-email-mail";
import { GDA_READ_TIMEOUT_MS, gdaReadClient } from "../../../../../src/games/gda-read";
import { profileFormRefusal } from "../../../../../src/profiles/form-refusal";
import { selectedOffer } from "../../../../../src/games/offer-selection";
import { checkWebThrottle } from "../../../../../src/http/throttle";
import { storeForEnv } from "../../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../../src/http/signed-cookie";
import { resolveRequestSession } from "../../../../../src/kit-session";
import { SESSION_COOKIE } from "../../../../../src/session-cookie";
import { roleRecheckConfigFor } from "../../../../../src/session-role-refresh";
import { isValidSessionToken } from "../../../../../src/sessions";
import {
  checkRequestThrottle,
  throttleStore,
  WRITE_THROTTLE_PER_MINUTE,
} from "../../../../../src/throttle";
import type { RequestHandler } from "./$types";

const sessionCookie = new Set([SESSION_COOKIE]);

async function database() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Account game lists unavailable");
  return db;
}

const store = async () => accountGameLists(await database());
export const POST: RequestHandler = ({ request }) => {
  return handleAccountGameList(request, env, {
    principal: async () => {
      const cookies = signedCookiePairs(request.headers.get("cookie"), sessionCookie);
      const wire = cookies.get(SESSION_COOKIE);
      if (!isValidSessionToken(await verifySignedCookie(wire, env.SESSION_SECRET))) return 401;
      const ip = await checkRequestThrottle(
        request,
        env,
        "account-games",
        WRITE_THROTTLE_PER_MINUTE,
      );
      if (ip.limited) return publicRateLimitResponse(request, undefined, ip.retryAfter);
      const auth = await resolveRequestSession(request, {
        sessionSecret: env.SESSION_SECRET,
        store: await storeForEnv(env),
        roleRecheck: roleRecheckConfigFor(env),
      });
      if (auth.status === "unknown") return 503;
      if (auth.status !== "authenticated" || !auth.session) return 401;
      if (!auth.session.member) return 403;
      const id = auth.session.userId;
      const sql = await throttleStore({ env });
      if (!sql) throw new Error("Account game list throttle unavailable");
      const key = `account-games-member:${id}`;
      const verdict = await checkWebThrottle(sql, key, WRITE_THROTTLE_PER_MINUTE);
      return verdict.limited ? publicRateLimitResponse(request, undefined, verdict.retryAfter) : id;
    },
    find: async (slug) => (await store()).find(slug),
    set: async (memberId, igdbId, list) => (await store()).set(memberId, igdbId, list),
    remove: async (memberId, slug) => (await store()).remove(memberId, slug),
    saveEdition: async (memberId, igdbId, selection) => {
      const client = gdaReadClient(env);
      if (!client) return false;
      const deadline = performance.now() + GDA_READ_TIMEOUT_MS;
      const game = await client.gameByIgdbId(igdbId);
      if (!game.ok) return false;
      const gameId = game.data.id;
      const prices = await client.gamePrices(
        gameId,
        selection.region,
        deadline - performance.now(),
      );
      if (!prices.ok) return false;
      const offer = selectedOffer(prices.data, { gameId, ...selection });
      if (!offer || offer.state === "not_listed") return false;
      return (await store()).saveEdition(memberId, igdbId, offer);
    },
    removeEdition: async (memberId, slug, offer) =>
      (await store()).removeEdition(memberId, slug, offer),
    setAlert: async (memberId, slug, alert) => {
      if (alert?.email && !alertEmailEnabled(env)) return false;
      const lists = await store();
      const appId = alert ? (await lists.steamApps(memberId, [slug])).get(slug) : undefined;
      if (alert && !(await alertTracked(gdaReadClient(env), appId))) return false;
      return lists.setAlert(memberId, slug, alert);
    },
    changeEmail: async (memberId, address) => {
      const secret = env.ALERT_STOP_SECRET;
      const mailer = env.PRICE_ALERT_MAILER;
      if (address === null) {
        const db = await database();
        if (await alertEmailTablePresent(db)) await alertEmailStore(db).stop({ memberId });
        return true;
      }
      if (!alertEmailEnabled(env) || !secret || !mailer) return false;
      const pending = await alertEmailStore(await database()).request(memberId, address);
      if (!pending) return false;
      return sendAlertEmailConfirmation(mailer, env.APP_URL, secret, memberId, address, pending);
    },
    refuse: (status) => profileFormRefusal(request, status),
  });
};
