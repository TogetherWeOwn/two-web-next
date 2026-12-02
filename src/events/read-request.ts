import type { Env } from "../env";
import { unhandledEndpointError } from "../error-responses";
import { safeRequestId } from "../http/request-log";
import { fetchPublicReadGuard, publicReadGuard, type Ctx } from "./routes-shared";

export interface EventRead {
  request: Request;
  env: Env;
  requestId: string | undefined;
  headers: Headers;
  admit: () => Promise<Response | null>;
}

export async function fetchEventRead(
  request: Request,
  env: Env,
  route: string,
  dispatchId: unknown,
  read: (input: EventRead) => Promise<Response>,
  format?: "feed",
): Promise<Response> {
  const requestId = safeRequestId(dispatchId);
  const headers = new Headers();
  const admit = () => fetchPublicReadGuard(request, env, requestId, format);
  let response: Response;
  try {
    response = await read({ request, env, requestId, headers, admit });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    response = await unhandledEndpointError(
      error,
      request,
      route,
      env.DISCORD_INVITE_URL,
      requestId,
      headers,
    );
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}

export async function honoEventRead(
  c: Ctx,
  read: (input: EventRead) => Promise<Response>,
): Promise<Response> {
  const headers = new Headers();
  const input = {
    request: c.req.raw,
    env: c.env,
    requestId: c.get("requestId"),
    headers,
    admit: () => publicReadGuard(c),
  };
  try {
    const response = await read(input);
    // Hono may merge a queued guard header over the public API's validated value.
    const retryAfter = headers.get("retry-after");
    if (response.status === 429 && retryAfter !== null) c.header("retry-after", retryAfter);
    return c.newResponse(response.body, response);
  } catch (error) {
    // Let the mounted error handler negotiate with the headers set before the failure.
    for (const [name, value] of headers) c.header(name, value);
    throw error;
  }
}

function decodeQueryPart(part: string): string {
  const value = part.replaceAll("+", " ");
  try {
    return decodeURIComponent(value);
  } catch {
    // Keep malformed UTF-8 percent runs literal, matching the legacy query grammar.
    return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

/** Match legacy first-value and percent-decoding rules for event endpoint filters. */
export function eventReadQuery(url: URL, name: string): string | undefined {
  for (const pair of url.search.slice(1).split("&")) {
    const separator = pair.indexOf("=");
    const key = separator < 0 ? pair : pair.slice(0, separator);
    if (decodeQueryPart(key) === name) {
      return separator < 0 ? "" : decodeQueryPart(pair.slice(separator + 1));
    }
  }
}

/** Fetch's static redirect helper requires absolute URLs. Keep the legacy relative Location. */
export function eventReadRedirect(headers: Headers, location: string, status: 301 | 302): Response {
  headers.set("location", /[^\x00-\xFF]/.test(location) ? encodeURI(location) : location);
  return new Response(null, { status, headers });
}
