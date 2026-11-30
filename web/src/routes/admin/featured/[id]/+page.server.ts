import { adminFormActions } from "../../../../lib/server/admin-form";
import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../../src/admin/db";
import { resolveKitFeaturedEdit } from "../../../../../../src/admin/kit-featured-edit";
import { getFeatured } from "../../../../../../src/admin/store-featured";
import type { PageServerLoad } from "./$types";

// Server-rendered only: the Hono edit form ships no JavaScript beyond the
// deferred dirty-guard island, so the Kit form carries no hydration bundle
// that the CSP (script-src 'self') would block.
//
// Same guard posture as every other Kit admin page: the shared layout guard
// owns the guest bounce, the non-moderator 403 and the outage 503, and the
// hook's member-read boundary owns classification and the audit. The load
// awaits parent() first so a guard rejection propagates before any work.
// The read is the shared getFeatured through resolveKitFeaturedEdit with the
// Hono admission and failure posture (non-canonical/missing IDs 404, missing
// database or classified outage 503); an uncaught load rejection would render
// SvelteKit's 500 error page instead.
//
// The edit and delete forms follow the same Admin ownership gate as the GET.
// The edit uses the shared form controller, and delete uses the separate
// catch-all action endpoint. Both retain their Hono fallback in mixed mode.
export const csr = false;

export const load: PageServerLoad = async ({ parent, params, setHeaders }) => {
  // Layout and page loads can run concurrently; authorize before acquiring the database.
  await parent();
  const db = await dbFor({ env });
  const outcome = await resolveKitFeaturedEdit(params.id, {
    db,
    get: getFeatured,
    appUrl: env.APP_URL,
    imageHosts: env.FEATURED_IMAGE_HOSTS,
  });
  if (outcome.kind === "unavailable") error(503, "Admin temporarily unavailable");
  if (outcome.kind === "notFound") error(404, "Featured content not found");
  setHeaders({ "cache-control": "private, no-store" });
  return { view: outcome.view };
};

export const actions = adminFormActions;
