// Keep the error envelope independent of database and event-read imports so
// global error handlers can use it without importing the read routes.
import type { Context } from "hono";
import type { Env } from "../env";
import type { EventReadWire } from "../events/read-request";
import {
  PUBLIC_DATA_ERROR_NEXT,
  type PublicDataErrorCode,
  type PublicDataErrorDto,
} from "./contracts";

type Ctx = Context<{ Bindings: Env }>;

export function apiError(
  c: Pick<EventReadWire, "requestId" | "json">,
  code: PublicDataErrorCode,
  message: string,
  status: 422 | 404 | 429 | 500 | 503,
  next = PUBLIC_DATA_ERROR_NEXT[code],
): Response {
  const body = {
    error: {
      code,
      message,
      request_id: c.requestId,
      next,
    } satisfies Omit<PublicDataErrorDto["error"], "request_id"> & {
      request_id: string | undefined;
    },
  };
  return c.json(body, status, { "cache-control": "no-store, private" });
}

export function isPublicApiPath(path: string): boolean {
  return path === "/api/public" || path.startsWith("/api/public/");
}

export function publicApiNotFound(c: Ctx): Response {
  return apiError(
    { requestId: c.get("requestId"), json: c.json },
    "not_found",
    "No such API path.",
    404,
    "Check the API path and retry.",
  );
}
