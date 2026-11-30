import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { fetchKitAlertProbe } from "../../../../../src/alert-probe";

export function POST({ request, locals }: Pick<RequestEvent, "request" | "locals">) {
  return fetchKitAlertProbe(request, env, locals.requestId);
}

export const prerender = false;
export const trailingSlash = "ignore";
