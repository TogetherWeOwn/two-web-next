import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { Context } from "hono";
import type { Env } from "../../../../src/env";
import { fetchKitStagingVoiceProbe } from "../../../../src/probes/staging-voice-move";
import { crossOriginRefusal } from "../../../../src/same-origin";

export function opsOriginRefusal(request: Request, requestId: string) {
  const c = new Context<{ Bindings: Env }>(request, {
    env,
    path: new URL(request.url).pathname,
  });
  c.set("requestId", requestId);
  return crossOriginRefusal(c);
}

export function respondToStagingVoiceProbe({
  request,
  locals,
}: Pick<RequestEvent, "request" | "locals">) {
  return fetchKitStagingVoiceProbe(request, env, locals.requestId);
}
