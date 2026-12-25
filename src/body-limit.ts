import { type Context, type Next } from "./http/context";
import type { Env } from "./env";
import { badRequest, payloadTooLarge } from "./errors";
import { BODY_LIMIT_BYTES, type BodyClass, limitRequestBody } from "./http/body-limit";

export { BODY_LIMIT_BYTES, type BodyClass };

export function requestBodyLimit<E extends { Bindings: Env } = { Bindings: Env }>(kind: BodyClass) {
  return async (c: Context<E>, next: Next) => {
    const result = await limitRequestBody(c.req.raw, kind);
    if (!result.ok) return result.status === 413 ? payloadTooLarge(c) : badRequest(c);
    c.req.raw = result.request;
    return next();
  };
}
