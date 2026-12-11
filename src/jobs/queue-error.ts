import { exceptionClass } from "../alerts";
import { diagnosticCode } from "../bot/diagnostic-code";

const MAX_CLASS_LENGTH = 100;
const MAX_SCOPE_LENGTH = 200;

export function sanitizeQueueCode(code: unknown): string {
  return diagnosticCode(code);
}

export function sanitizeQueueScope(value: string): string {
  return value.replace(/[\r\n]+/g, "_").slice(0, MAX_SCOPE_LENGTH);
}

export function queueExceptionClass(err: unknown): string {
  return exceptionClass(err).slice(0, MAX_CLASS_LENGTH);
}

export function terminalFailureReason(): string {
  return "BotTerminalError";
}

export function botRefusalReason(job: string, code: unknown): string {
  return `The bot refused ${job} with \`${sanitizeQueueCode(code)}\``;
}

export function botRetryExhaustedReason(job: string, code: unknown, attempts: number): string {
  return `The bot refused ${job} with a retryable \`${sanitizeQueueCode(code)}\` on all ${attempts} attempts.`;
}
