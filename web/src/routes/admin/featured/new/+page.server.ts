import type { PageServerLoad } from "./$types";

// Server-rendered only: the Hono new form ships no JavaScript beyond the
// deferred dirty-guard island, so the Kit form carries no hydration bundle
// that the CSP (script-src 'self') would block.
//
// Same guard posture as every other Kit admin page: the shared layout guard
// owns the guest bounce, the non-moderator 403 and the outage 503, and the
// hook's member-read boundary owns classification and the audit. The load
// awaits parent() first so a guard rejection propagates before any work —
// there is no database read on this route (the Hono GET /admin/featured/new
// handler renders the empty form with no store access), so there is nothing
// else to fail. Exactly one setHeaders call on the success path: SvelteKit
// throws `header_already_set` on a double-set.
//
// The form posts to /admin/featured. The list route's default action invokes
// the shared create controller when Kit owns the request.
export const csr = false;

export const load: PageServerLoad = async ({ parent, setHeaders }) => {
  // Layout and page loads can run concurrently; authorize before anything else.
  await parent();
  setHeaders({ "cache-control": "private, no-store" });
  return {};
};
