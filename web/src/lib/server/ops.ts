import type { RequestEvent } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { fetchCrossOriginResponse } from "../../../../src/error-responses";
import { fetchKitStagingVoiceProbe } from "../../../../src/probes/staging-voice-move";

export function opsOriginRefusal(request: Request, requestId: string) {
  return fetchCrossOriginResponse(request, env.DISCORD_INVITE_URL, requestId);
}

export function respondToStagingVoiceProbe({
  request,
  locals,
}: Pick<RequestEvent, "request" | "locals">) {
  return fetchKitStagingVoiceProbe(request, env, locals.requestId);
}
