import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { Context } from "hono";
import type { Env } from "../../../../src/env";
import {
  fetchKitStagingVoiceProbe,
  STAGING_VOICE_MOVE_PATH,
  STAGING_VOICE_SESSION_PATH,
} from "../../../../src/probes/staging-voice-move";
import { crossOriginRefusal } from "../../../../src/same-origin";

const routes = [
  { method: "POST", path: STAGING_VOICE_MOVE_PATH },
  { method: "POST", path: STAGING_VOICE_SESSION_PATH },
].map((route) => ({ ...route, enabled: true, reads: "public" }) as const);

export function opsOriginRefusal(request: Request, requestId: string) {
  const c = new Context<{ Bindings: Env }>(request, {
    env,
    path: new URL(request.url).pathname,
  });
  c.set("requestId", requestId);
  return crossOriginRefusal(c);
}

export function kitOpsFamily() {
  return { flag: env.KIT_ROUTE_OPS, routes, crossOriginRefusal: opsOriginRefusal };
}

export function respondToStagingVoiceProbe({
  request,
  locals,
}: Pick<RequestEvent, "request" | "locals">) {
  return fetchKitStagingVoiceProbe(request, env, locals.requestId);
}
