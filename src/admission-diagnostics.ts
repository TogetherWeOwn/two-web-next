import { type Context } from "./http/context";
import { safeRequestId } from "./request-log";

export function admissionExceptionClass(err: unknown): string {
  try {
    if (err instanceof TypeError) return "TypeError";
    if (err instanceof RangeError) return "RangeError";
    if (err instanceof ReferenceError) return "ReferenceError";
    if (err instanceof SyntaxError) return "SyntaxError";
    if (err instanceof URIError) return "URIError";
    if (err instanceof EvalError) return "EvalError";
    if (err instanceof AggregateError) return "AggregateError";
    if (err instanceof Error) return "Error";
  } catch {
    return "unknown";
  }
  return "unknown";
}

export function warnAdmissionStoreFailure(
  c: Context,
  throttle: "join" | "profile-write",
  err: unknown,
): void {
  warnAdmissionStoreFailureFor(c.get("requestId"), throttle, err);
}

export function warnAdmissionStoreFailureFor(
  rawRequestId: unknown,
  throttle: "join" | "profile-write",
  err: unknown,
): void {
  const requestId = safeRequestId(rawRequestId);
  console.warn(
    JSON.stringify({
      event: throttle === "join" ? "join.throttle.store_failed" : "profile.throttle.store_failed",
      throttle,
      exception: admissionExceptionClass(err),
      ...(requestId ? { request_id: requestId } : {}),
    }),
  );
}
