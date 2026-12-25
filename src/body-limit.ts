import type { MiddlewareHandler } from "hono";
import type { Env } from "./env";
import { badRequest, payloadTooLarge } from "./errors";
import { BODY_LIMIT_BYTES, type BodyClass, limitRequestBody } from "./http/body-limit";

export { BODY_LIMIT_BYTES, type BodyClass };

const LIMITED = Symbol("body-limited");

export function requestBodyLimit<E extends { Bindings: Env } = { Bindings: Env }>(
  kind: BodyClass,
): MiddlewareHandler<E> {
  const middleware: MiddlewareHandler<E> = async (c, next) => {
    const result = await limitRequestBody(c.req.raw, kind);
    if (!result.ok) return result.status === 413 ? payloadTooLarge(c) : badRequest(c);
    c.req.raw = result.request;
    return next();
  };
  (middleware as unknown as Record<symbol, BodyClass>)[LIMITED] = kind;
  return middleware;
}

export function bodyLimitClass(handler: unknown): BodyClass | undefined {
  const seen = new Set<unknown>();
  while (typeof handler === "function" && !seen.has(handler)) {
    seen.add(handler);
    const kind = (handler as unknown as Record<symbol, BodyClass>)[LIMITED];
    if (kind) return kind;
    // Hono mounts apps with a local onError through this composed-handler link.
    // Follow only that link so the inventory still inspects the actual limiter.
    handler = Reflect.get(handler, "__COMPOSED_HANDLER");
  }
  return undefined;
}
