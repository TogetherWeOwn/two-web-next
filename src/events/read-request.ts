import type { ContentfulStatusCode, StatusCode } from "hono/utils/http-status";
import type { Env } from "../env";
import { unhandledEndpointError } from "../error-responses";
import { safeRequestId } from "../http/request-log";
import { fetchPublicReadGuard, publicReadGuard, type Ctx } from "./routes-shared";

// Only the request and response operations used by the shared read handlers.
export interface EventReadWire {
  env: Env;
  req: {
    url: string;
    path: string;
    method: string;
    header(name: string): string | undefined;
    query(name: string): string | undefined;
  };
  res: { headers: Headers };
  requestId: string | undefined;
  header(name: string, value: string): void;
  body(body: string | null, status?: StatusCode, headers?: Record<string, string>): Response;
  json(body: object, status?: ContentfulStatusCode, headers?: Record<string, string>): Response;
  admit(): Promise<Response | null>;
}

export async function fetchEventRead(
  request: Request,
  env: Env,
  route: string,
  dispatchId: unknown,
  read: (input: EventReadWire) => Promise<Response>,
): Promise<Response> {
  const requestId = safeRequestId(dispatchId);
  const headers = new Headers();
  const url = new URL(request.url);
  const withHeaders = (extra?: Record<string, string>) => {
    const merged = new Headers(headers);
    for (const [name, value] of Object.entries(extra ?? {})) merged.set(name, value);
    return merged;
  };
  const input: EventReadWire = {
    env,
    req: {
      url: request.url,
      path: url.pathname,
      method: request.method,
      header: (name) => request.headers.get(name) ?? undefined,
      query: (name) => eventReadQuery(url, name),
    },
    res: { headers },
    requestId,
    header: (name, value) => headers.set(name, value),
    body: (body, status, extra) => new Response(body, { status, headers: withHeaders(extra) }),
    json: (body, status, extra) => Response.json(body, { status, headers: withHeaders(extra) }),
    admit: () => fetchPublicReadGuard(request, env, requestId),
  };
  let response: Response;
  try {
    response = await read(input);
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

export function honoReadWire(c: Ctx): EventReadWire {
  return {
    env: c.env,
    req: c.req,
    get res() {
      return c.res;
    },
    requestId: c.get("requestId"),
    header: c.header,
    body: c.newResponse,
    json: c.json,
    admit: () => publicReadGuard(c),
  };
}

function decodeQueryPart(part: string): string {
  const value = part.replaceAll("+", " ");
  try {
    return decodeURIComponent(value);
  } catch {
    // Preserve malformed percent runs, matching the legacy filter grammar.
    return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

function eventReadQuery(url: URL, name: string): string | undefined {
  for (const pair of url.search.slice(1).split("&")) {
    const separator = pair.indexOf("=");
    const key = separator < 0 ? pair : pair.slice(0, separator);
    if (decodeQueryPart(key) === name) {
      return separator < 0 ? "" : decodeQueryPart(pair.slice(separator + 1));
    }
  }
}
