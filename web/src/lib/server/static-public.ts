import { env } from "cloudflare:workers";
import { fetchKitStaticText } from "../../../../src/static-public";
import type { RequestEvent } from "@sveltejs/kit";

export async function staticPublicGet({
  request,
  route,
  locals,
}: Pick<RequestEvent, "request" | "route" | "locals">) {
  return (
    (await fetchKitStaticText(request, env, locals.requestId, route.id ?? undefined)) ??
    new Response(null, { status: 405, headers: { allow: "GET, HEAD" } })
  );
}
