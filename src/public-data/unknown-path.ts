import type { EventReadWire } from "../events/read-request";
import {
  PUBLIC_DATA_ERROR_NEXT,
  type PublicDataErrorCode,
  type PublicDataErrorDto,
} from "./contracts";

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

export function publicApiNotFound(requestId: string | undefined): Response {
  return apiError(
    { requestId, json: (body, status, headers) => Response.json(body, { status, headers }) },
    "not_found",
    "No such API path.",
    404,
    "Check the API path and retry.",
  );
}
