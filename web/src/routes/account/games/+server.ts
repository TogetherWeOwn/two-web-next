import { env } from "cloudflare:workers";
import { alertTracked } from "../../../../../src/games/account-lists";
import { handleAccountGameList } from "../../../../../src/games/account-list-route";
import { alertEmailStore, alertEmailTablePresent } from "../../../../../src/games/alert-email";
import {
  alertEmailEnabled,
  sendAlertEmailConfirmation,
} from "../../../../../src/games/alert-email-mail";
import { GDA_READ_TIMEOUT_MS, gdaReadClient } from "../../../../../src/games/gda-read";
import { profileFormRefusal } from "../../../../../src/profiles/form-refusal";
import { selectedOffer } from "../../../../../src/games/offer-selection";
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
    remove: async (memberId, slug, from) => (await store()).remove(memberId, slug, from),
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
