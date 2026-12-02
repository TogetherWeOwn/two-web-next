import { env } from "cloudflare:workers";
import { catalogNotFound } from "../../../../src/games/routes";
import { fetchKitSeo } from "../../../../src/kit-seo-fetch";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const GET: RequestHandler = async ({ request, locals }) =>
  (await fetchKitSeo(request, env, locals.requestId)) ?? catalogNotFound(request);
