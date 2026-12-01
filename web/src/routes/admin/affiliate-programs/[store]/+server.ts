import { env } from "cloudflare:workers";
import { fetchKitAffiliatePrograms } from "../../../../../../src/admin/kit-affiliate-programs";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const PATCH: RequestHandler = ({ request, locals }) =>
  fetchKitAffiliatePrograms(request, env, locals.requestId!);
