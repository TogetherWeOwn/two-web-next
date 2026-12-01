import type { RequestHandler } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { readEventMarkdown } from "../../../../src/ai-friendly/event-markdown";
import {
  EVENT_MARKDOWN_PATH,
  EVENTS_MARKDOWN_PATH,
  KIT_EVENT_MARKDOWN_ROUTES,
  kitEventMarkdownKey,
  legacyEventMarkdownKey,
} from "../../../../src/ai-friendly/kit-event-markdown-routes";
import { unhandledEndpointError } from "../../../../src/error-responses";
import { safeRequestId } from "../../../../src/http/request-log";

export const trailingSlash = "ignore";

async function respondToMarkdown(
  request: Request,
  requestId: unknown,
  keyFor?: () => string,
): Promise<Response> {
  const id = safeRequestId(requestId);
  try {
    return await readEventMarkdown(request, env, id, keyFor);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const response = await unhandledEndpointError(
      error,
      request,
      keyFor ? EVENT_MARKDOWN_PATH : EVENTS_MARKDOWN_PATH,
      env.DISCORD_INVITE_URL,
      id,
    );
    return request.method === "HEAD" ? new Response(null, response) : response;
  }
}

export function eventMarkdown(kind: "collection" | "detail"): RequestHandler {
  return ({ request, locals }) =>
    respondToMarkdown(
      request,
      locals.requestId,
      kind === "collection" ? undefined : () => kitEventMarkdownKey(request) ?? "",
    );
}

export function kitEventMarkdownFamily() {
  return {
    flag: env.KIT_ROUTE_EVENT_MARKDOWN,
    routes: KIT_EVENT_MARKDOWN_ROUTES,
    legacySuffix: {
      path: EVENT_MARKDOWN_PATH,
      keyFor: legacyEventMarkdownKey,
      read: (request: Request, key: string, requestId: string) =>
        respondToMarkdown(request, requestId, () => key),
    },
  };
}
