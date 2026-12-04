import { fail } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../src/admin/db";
import { readCappedBody } from "../../../../../src/csp-report-body";
import { alertEmailStore, openAlertEmailToken } from "../../../../../src/games/alert-email";
import { alertStopKey, openAlertStop, stopPriceAlerts } from "../../../../../src/games/alert-stop";
import type { Actions, PageServerLoad } from "./$types";

export const csr = false;
const privateHeaders = { "cache-control": "no-store, private" };

async function memberFor(token: string | null) {
  if (!token) return null;
  const key = await alertStopKey(env.ALERT_STOP_SECRET);
  return key ? openAlertStop(key, token) : null;
}

async function emailFor(fields: URLSearchParams) {
  if (fields.size !== 1) return null;
  const purpose = fields.has("confirm") ? "confirm" : "unsubscribe";
  if (
    purpose === "confirm" &&
    !(env.ACCOUNT_PRICE_ALERTS_ENABLED === "true" && env.ACCOUNT_GAME_RETENTION_ENABLED === "true")
  )
    return null;
  const token = fields.get(purpose);
  if (!token) return null;
  const id = await openAlertEmailToken(env.ALERT_STOP_SECRET ?? "", purpose, token);
  return id ? { purpose, token, id } : null;
}

export const load: PageServerLoad = async ({ request, url, setHeaders }) => {
  // An HTML form response runs the load again after the action.
  if (request.method !== "POST") setHeaders(privateHeaders);
  const email = await emailFor(url.searchParams);
  if (email) return { valid: true, token: email.token, purpose: email.purpose };
  const token = url.searchParams.get("t");
  return (await memberFor(token)) ? { valid: true, token } : { valid: false, token: null };
};

export const actions = {
  default: async ({ request, setHeaders }) => {
    setHeaders(privateHeaders);
    const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return fail(400, { invalid: true });

    const body = await readCappedBody(request, 150);
    if (body.truncated) return fail(400, { invalid: true });
    const fields = new URLSearchParams(body.text);
    const email = await emailFor(fields);
    const memberId = fields.size === 1 ? await memberFor(fields.get("t")) : null;
    if (!memberId && !email) return fail(400, { invalid: true });

    const db = await dbFor({ env });
    if (!db) return fail(503, { unavailable: true });
    if (email) {
      const store = alertEmailStore(db);
      const confirming = email.purpose === "confirm";
      const changed = confirming
        ? await store.confirm(email.id)
        : await store.stop({ id: email.id });
      if (!changed) return fail(400, { invalid: true });
      return confirming ? { confirmed: true } : { unsubscribed: true };
    }
    if (!memberId) return fail(400, { invalid: true });
    await stopPriceAlerts(db, memberId);
    return { stopped: true };
  },
} satisfies Actions;
