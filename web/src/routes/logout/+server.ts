import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { fetchKitSignOut } from "../../../../src/kit-sign-out";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals }) => {
  const response = await fetchKitSignOut(request, env, locals.requestId);
  if (!response) error(404);
  return response;
};

export const prerender = false;
export const trailingSlash = "ignore";
