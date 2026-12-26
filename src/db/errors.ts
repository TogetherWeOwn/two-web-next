// postgres transport errors can be wrapped in DrizzleQueryError.cause. Match
// structured driver codes, never query/message text (which may contain secrets).
const TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
]);
const SERVER_UNAVAILABLE_CODES = new Set(["57P01", "57P02", "57P03", "53300", "55P03", "57014"]);
const QUERY_CANCELLATION_CODES = new Set(["55P03", "57014"]);

/** The connection is gone: the driver closed it, or the server sent an error that ends the session. */
export function isConnectionLost(error: unknown): boolean {
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  return (
    severity === "FATAL" ||
    severity === "PANIC" ||
    (typeof code === "string" && (TRANSPORT_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)))
  );
}

/**
 * The connection is gone and the server never said why. The driver then fails every
 * unanswered statement alike, so the one it names is only the first without a reply.
 */
export function isUnexplainedLoss(error: unknown): boolean {
  return isConnectionLost(error) && !(error as { severity?: unknown }).severity;
}

export function isDatabaseQueryCancellation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!(current instanceof Error)) return false;
    const coded = current as Error & { code?: unknown };
    if (
      current.name === "PostgresError" &&
      typeof coded.code === "string" &&
      QUERY_CANCELLATION_CODES.has(coded.code)
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

export function isDatabaseUnavailable(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!(current instanceof Error)) return false;
    const coded = current as Error & { code?: unknown };
    if (typeof coded.code === "string") {
      if (TRANSPORT_CODES.has(coded.code)) return true;
      if (
        current.name === "PostgresError" &&
        (/^08[0-9A-Z]{3}$/.test(coded.code) || SERVER_UNAVAILABLE_CODES.has(coded.code))
      ) {
        return true;
      }
    }
    current = current.cause;
  }
  return false;
}
