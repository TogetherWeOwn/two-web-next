import type { ContentfulStatusCode } from "hono/utils/http-status";
import { RSVP_COPY, throttleWaitCopy } from "../islands/contracts-rsvp-button";
import type { HtmlOutcome, HtmlOutcomeRenderer } from "../html-outcome";
import { rsvpPageReturnPath } from "./attendee-paths";

export interface RsvpRefusalModel {
  title: string;
  message: string;
  returnPath: string;
}

export const RSVP_REFUSAL_GENERIC_MESSAGE =
  "Nothing changed. Return to the event to check availability and try again.";

export interface RsvpRefusalInput {
  status: number;
  retryAfter: string | null;
  eventKey: string;
  attendeePage?: number;
}

/**
 * Map one refused write onto the refusal model. A throttled write names the
 * announced wait (the served throttle copy with the controller's seconds, or
 * its moment fallback when the header is missing); every other refusal keeps
 * the generic message so error detail never leaks into the page.
 */
export function rsvpRefusalModelFor(input: RsvpRefusalInput): RsvpRefusalModel {
  const message =
    input.status === 429
      ? throttleWaitCopy(input.retryAfter ? Number(input.retryAfter) : null)
      : RSVP_REFUSAL_GENERIC_MESSAGE;
  const page = input.attendeePage ?? 1;
  return {
    title: RSVP_COPY.failedTitle,
    message,
    returnPath: rsvpPageReturnPath(input.eventKey, page),
  };
}

export interface RsvpRefusalOutcomeOptions {
  status?: ContentfulStatusCode;
  headers?: Record<string, string>;
}

/**
 * Build one refusal outcome for the injected renderer. Status stays 200
 * unless the caller overrides it; headers carry only what the caller passes
 * (the controller's Retry-After). The private no-store cache posture and the
 * throttle's Vary already ride the context presets the JSON controller set
 * before refusing, so the outcome adds none of its own — forcing a default
 * here would reorder the served directives without changing their meaning.
 */
export function rsvpRefusalOutcome(
  model: RsvpRefusalModel,
  renderer: HtmlOutcomeRenderer<RsvpRefusalModel>,
  options?: RsvpRefusalOutcomeOptions,
): HtmlOutcome<RsvpRefusalModel> {
  return {
    model,
    renderer,
    status: options?.status ?? 200,
    headers: options?.headers ? { ...options.headers } : undefined,
  };
}
