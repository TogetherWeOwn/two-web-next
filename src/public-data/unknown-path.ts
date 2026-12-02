// Keep the error envelope independent of database and event-read imports so
// global error handlers can use it without importing the read routes.
import type { Context } from "hono";
import type { Env } from "../env";
import {
  PUBLIC_DATA_ERROR_NEXT,
  type PublicDataErrorCode,
  type PublicDataErrorDto,
} from "./contracts";

export type Ctx = Context<{ Bindings: Env }>;

export function apiError(
  requestId: string | undefined,
  code: PublicDataErrorCode,
  message: string,
  status: 422 | 404 | 500 | 503,
  headers: Headers,
  next = PUBLIC_DATA_ERROR_NEXT[code],
): Response {
  const body: PublicDataErrorDto = {
    error: {
      code,
      message,
      request_id: requestId,
      next,
    },
  };
  headers.set("cache-control", "no-store, private");
  return Response.json(body, { status, headers });
}

export function isPublicApiPath(path: string): boolean {
  return path === "/api/public" || path.startsWith("/api/public/");
}

export function publicApiNotFound(c: Context<{ Bindings: Env }>): Response {
  const response = apiError(
    c.get("requestId"),
    "not_found",
    "No such API path.",
    404,
    new Headers(),
    "Check the API path and retry.",
  );
  return c.newResponse(response.body, response);
}
