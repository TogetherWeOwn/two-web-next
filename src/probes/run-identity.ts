import { createHash } from "node:crypto";
import { BotTerminalError } from "../jobs/types";

export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const RUN_ID_RULE =
  "a run identity (--run-id) is 1-64 characters: letters, digits, underscore and hyphen, starting with a letter or digit";

/**
 * Validate a caller-supplied run identity. Throws BotTerminalError (exit 2:
 * misconfigured) on a malformed identity. Never echoes the value: even a
 * refused option can contain a credential that belongs in the environment.
 */
export function validateRunId(runId: string): void {
  if (!RUN_ID_RE.test(runId)) {
    throw new BotTerminalError(`invalid run identity: ${RUN_ID_RULE}.`);
  }
}

const hash = (runId: string, purpose: string): Buffer =>
  createHash("sha256").update(runId, "utf8").update("\0", "utf8").update(purpose, "utf8").digest();

export function deriveUuid(runId: string, purpose: string): string {
  const bytes = [...hash(runId, purpose).subarray(0, 16)];
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function deriveEventKey(runId: string): string {
  return `tog10112-${hash(runId, "smoke:event-key").toString("hex").slice(0, 12)}`;
}

const PAYLOAD_CLOCK_BASE_MS = Date.UTC(2030, 0, 1);
const PAYLOAD_CLOCK_SPAN_MS = 366 * 86_400_000;

export function derivePayloadAt(runId: string): Date {
  const spread = Number(
    hash(runId, "probe:payload-clock").readBigUInt64BE() % BigInt(PAYLOAD_CLOCK_SPAN_MS),
  );
  return new Date(PAYLOAD_CLOCK_BASE_MS + spread);
}
