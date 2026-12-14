import { env } from "cloudflare:workers";
import { alertTracked } from "../../../../../src/games/account-lists";
import { handleAccountGameList } from "../../../../../src/games/account-list-route";
import { alertEmailStore, alertEmailTablePresent } from "../../../../../src/games/alert-email";
import {
  alertEmailEnabled,
  sendAlertEmailConfirmation,
} from "../../../../../src/games/alert-email-mail";
import { gdaReadClient } from "../../../../../src/games/gda-read";
import {
  accountDatabase as database,
  accountGameStore as store,
  accountMember,
} from "#lib/server/account-member.ts";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request }) =>
  handleAccountGameList(request, env, {
    principal: () => accountMember(request),
    find: async (slug) => (await store()).find(slug),
    set: async (memberId, igdbId, list) => (await store()).set(memberId, igdbId, list),
    remove: async (memberId, slug) => (await store()).remove(memberId, slug),
    setAlert: async (memberId, slug, alert) => {
      if (alert?.email && !alertEmailEnabled(env)) return false;
      const lists = await store();
      const appId = alert ? (await lists.steamApps([slug])).get(slug) : undefined;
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
  });
