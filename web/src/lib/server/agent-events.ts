import type { RequestEvent } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { AGENT_EVENTS_PATH, handleAgentEvents } from "../../../../src/agent-events/route";
import { apiUploadRefusal, unhandledEndpointError } from "../../../../src/error-responses";
import { limitRequestBody } from "../../../../src/http/body-limit";

const routes = [
  { method: "POST", path: AGENT_EVENTS_PATH, enabled: true, reads: "public" },
] as const;

export function kitAgentEventsFamily() {
  return { flag: env.KIT_ROUTE_AGENT_EVENTS, routes };
}

// The hook owns exact routing, host trust and response decoration.
export async function respondToAgentEvents({
  request,
  locals,
}: Pick<RequestEvent, "request" | "locals">) {
  const { requestId } = locals;
  if (!requestId) throw new Error("Agent events require an admitted request");
  try {
    const limited = await limitRequestBody(request, "agent");
    if (!limited.ok) return apiUploadRefusal(limited.status, requestId);
    return await handleAgentEvents(limited.request, env, requestId, waitUntil);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unhandledEndpointError(
      error,
      request,
      AGENT_EVENTS_PATH,
      env.DISCORD_INVITE_URL,
      requestId,
    );
  }
}
