import { type Context } from "./http/context";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { safeRequestId } from "./request-log";

export const REFUSAL_CODES = [
  "cross_origin",
  "forbidden",
  "invalid",
  "method_not_allowed",
  "not_found",
  "unauthenticated",
  "unsupported_media_type",
] as const;

export type RefusalCode = (typeof REFUSAL_CODES)[number];

export function refusalBody(error: RefusalCode, id: unknown) {
  const requestId = safeRequestId(id);
  return { error, ...(requestId ? { request_id: requestId } : {}) };
}

export function jsonRefusal(
  c: Context,
  error: RefusalCode,
  status: ContentfulStatusCode,
  extra: Record<string, unknown> = {},
): Response {
  return c.json({ ...refusalBody(error, c.get("requestId")), ...extra }, status);
}
