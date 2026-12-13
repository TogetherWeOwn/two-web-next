import { adminFormActions } from "../../../../lib/server/admin-form";
import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../../src/admin/db";
import { resolveKitFeaturedEdit } from "../../../../../../src/admin/kit-featured-edit";
import { getFeatured } from "../../../../../../src/admin/store-featured";
import type { PageServerLoad } from "./$types";

// The read is the shared getFeatured through resolveKitFeaturedEdit with the
// Hono admission and failure posture (non-canonical/missing IDs 404, missing
// database or classified outage 503); an uncaught load rejection would render
// SvelteKit's 500 error page instead.
export const csr = false;

export const load: PageServerLoad = async ({ parent, params, setHeaders }) => {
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
