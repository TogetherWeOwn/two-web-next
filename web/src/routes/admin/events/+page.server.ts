import { adminFormActions } from "../../../lib/server/admin-form";
import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../src/admin/db";
import { parseEventListQuery } from "../../../../../src/admin/event-list";
import { buildEventListView } from "../../../../../src/admin/kit-events";
import { listEvents } from "../../../../../src/admin/store-event-reads";
import { isDatabaseUnavailable } from "../../../../../src/db/errors";
import { alertRequestError } from "../../../../../src/alerts";
import type { PageServerLoad } from "./$types";

// The guard must settle first: SvelteKit starts layout and page loads
// together, so the read below waits on parent() — a guest 302 or
// non-moderator 403 propagates before any database work. Keep the await
// outside the try: only store failures map to 503.
// No database answers the shared 503. A failed read emits the leak-free
// error.alert diagnostic first (mirroring the event-edit resolver legs). A
// database outage then maps to the same 503, because an uncaught load
// rejection renders SvelteKit's 500 error page. Any other failure rethrows.
// Exactly one setHeaders call on the success path: SvelteKit throws
// `header_already_set` on a double-set, so the error paths set none.
export const csr = false;

export const load: PageServerLoad = async ({ parent, url, setHeaders }) => {
  await parent();
  const db = await dbFor({ env });
  if (!db) error(503, "Admin temporarily unavailable");
  // First value wins per key, matching the Hono handler's c.req.query():
  // Object.fromEntries(url.searchParams) would keep the last duplicate.
  const raw: Record<string, string> = {};
  for (const [k, v] of url.searchParams) if (!(k in raw)) raw[k] = v;
  const query = parseEventListQuery(raw);
  let fetched;
  try {
    fetched = await listEvents(db, raw);
  } catch (err) {
    alertRequestError(err, { method: "GET", route: "/admin/events" });
    if (isDatabaseUnavailable(err)) error(503, "Admin temporarily unavailable");
    throw err;
  }
  setHeaders({ "cache-control": "private, no-store" });
  return buildEventListView(query, fetched);
};

export const actions = adminFormActions;
