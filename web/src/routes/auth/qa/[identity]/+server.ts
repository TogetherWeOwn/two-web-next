import { env } from "cloudflare:workers";
import { fetchKitQaLogin } from "../../../../../../src/auth/qa-login";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request, params, locals }) =>
  fetchKitQaLogin(request, env, params.identity, locals.requestId);

export const prerender = false;
export const trailingSlash = "ignore";
