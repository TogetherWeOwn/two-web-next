import { env } from "cloudflare:workers";
import { fetchKitAffiliatePrograms } from "../../../../../src/admin/kit-affiliate-programs";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const GET: RequestHandler = ({ request, locals }) =>
  fetchKitAffiliatePrograms(request, env, locals.requestId!);

export const HEAD = GET;
