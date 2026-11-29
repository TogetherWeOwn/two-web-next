import { env } from "cloudflare:workers";
import { deployVersionResponse } from "../../../../src/version";

export const prerender = false;
export const trailingSlash = "ignore";

export const GET = () => deployVersionResponse(env.CF_VERSION_METADATA);
export const HEAD = () => new Response(null, GET());
