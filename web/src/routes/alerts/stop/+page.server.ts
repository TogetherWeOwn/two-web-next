import { fail } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../src/admin/db";
import { readCappedBody } from "../../../../../src/csp-report-body";
import { alertStopKey, openAlertStop, stopPriceAlerts } from "../../../../../src/games/alert-stop";
import type { Actions, PageServerLoad } from "./$types";

export const csr = false;
const privateHeaders = { "cache-control": "no-store, private" };

async function memberFor(token: string | null) {
  if (!token) return null;
  const key = await alertStopKey(env.ALERT_STOP_SECRET);
  return key ? openAlertStop(key, token) : null;
}

export const load: PageServerLoad = async ({ request, url, setHeaders }) => {
  // An HTML form response runs the load again after the action.
  if (request.method !== "POST") setHeaders(privateHeaders);
  const token = url.searchParams.get("t");
  return (await memberFor(token)) ? { valid: true, token } : { valid: false, token: null };
};

export const actions = {
  default: async ({ request, setHeaders }) => {
    setHeaders(privateHeaders);
    const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return fail(400, { invalid: true });

    // The form sends one field with a token of at most 64 base64url characters.
    const body = await readCappedBody(request, 128);
    if (body.truncated) return fail(400, { invalid: true });
    const fields = new URLSearchParams(body.text);
    const memberId = fields.size === 1 ? await memberFor(fields.get("t")) : null;
    if (!memberId) return fail(400, { invalid: true });

    const db = await dbFor({ env });
    if (!db) return fail(503, { unavailable: true });
    await stopPriceAlerts(db, memberId);
    return { stopped: true };
  },
} satisfies Actions;
