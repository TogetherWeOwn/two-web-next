import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { dbFor } from "../../../../../../src/admin/db";
import { resolveKitJoinAttemptDetail } from "../../../../../../src/admin/kit-join-attempt-detail";
import { getJoinAttempt } from "../../../../../../src/admin/reads";
import type { PageServerLoad } from "./$types";

// Same reads and failure posture as the Hono GET /admin/join-attempts/:id
// handler (src/admin/routes.tsx): the canonical-ID admission 404s before any
// record lookup, the shared getJoinAttempt retention-window lookup answers
// the row, and a missing row answers the same 404. No DB answers the shared
// 503; a classified database outage maps to the same 503 instead of
// SvelteKit's 500 error page. Any other rejection renders that branded 500
// shell, which the hook's member-read boundary releases only after its audit
// decision, so an audit failure still releases no trace data.
export const csr = false;

export const load: PageServerLoad = async ({ parent, params, setHeaders }) => {
  await parent();
  const db = await dbFor({ env });
  const outcome = await resolveKitJoinAttemptDetail(params.id, { db, get: getJoinAttempt });
  if (outcome.kind === "unavailable") error(503, "Admin temporarily unavailable");
  if (outcome.kind === "notFound") error(404, "Join attempt not found");
  setHeaders({ "cache-control": "private, no-store" });
  return { view: outcome.view };
};
