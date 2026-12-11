// Import-free and strip-safe: src/roles.ts loads this from the strip-only
// bin/check-moderators.mjs CLI.

const MAX_EXCEPTION_CLASS_LENGTH = 100;

export function sanitizeExceptionClass(raw: unknown): string {
  const name = typeof raw === "string" ? raw : "unknown";
  return name.replace(/[\r\n]+/g, "_").slice(0, MAX_EXCEPTION_CLASS_LENGTH) || "unknown";
}
