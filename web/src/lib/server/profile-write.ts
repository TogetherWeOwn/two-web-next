import type { RequestEvent } from "@sveltejs/kit";
import type { Env } from "../../../../src/env";
import { KIT_PROFILE_WRITE_ROUTE_ID } from "../../../../src/profiles/kit-write-route";
import { writeKitProfileEndpoint } from "../../../../src/profiles/kit-write";

export async function resolveProfileWrite(
  event: RequestEvent,
  render: () => Promise<Response>,
  env: Env,
): Promise<Response> {
  if (event.request.method !== "POST" || event.route.id !== KIT_PROFILE_WRITE_ROUTE_ID) {
    return render();
  }
  return writeKitProfileEndpoint(event.request, env, event.locals.requestId);
}
