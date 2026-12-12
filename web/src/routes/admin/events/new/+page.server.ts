import type { PageServerLoad } from "./$types";
import { buildEventCreateView } from "../../../../../../src/admin/kit-event-create";

// Same shape as the Hono new-event form (src/admin/routes.tsx,
// admin.events.create): empty values and no errors on a fresh GET. The guard
// must settle first: SvelteKit starts layout and page loads together, so the
// read below waits on parent() — a guest 302 or non-moderator 403 propagates
// before any work. Keep the await outside the try: there is no store read to
// map to 503 here. Exactly one setHeaders call on the success path:
// SvelteKit throws `header_already_set` on a double-set.
export const csr = false;

export const load: PageServerLoad = async ({ parent, setHeaders }) => {
  await parent();
  setHeaders({ "cache-control": "private, no-store" });
  return buildEventCreateView({}, {});
};
