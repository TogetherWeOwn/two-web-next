import { env } from "cloudflare:workers";
import { writeKitProfileEndpoint } from "../../../../../src/profiles/kit-write";
import type { RequestHandler } from "./$types";

export const PATCH: RequestHandler = ({ request, locals }) =>
  writeKitProfileEndpoint(request, env, locals.requestId);
