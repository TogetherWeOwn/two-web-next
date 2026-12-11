// RSVP refusal outcome over the shared HTML outcome renderer.
//
// The no-JS POST /e/:key/rsvp adapter refuses writes that the locked service
// already decided (closed event, throttled member, database outage) with a
// branded page inside the event shell. The controller supplies this typed
// model, the refusal status and the extra headers; the injected renderer turns
// the model into bytes exactly once per outcome object, so a re-read never
// double-renders and never re-executes the mutation. Framework-free: the core
// never imports Hono JSX or Svelte. The Hono adapter lives in
// ./rsvp-refusal-hono; a future Svelte SSR adapter consumes the same model and
// only the injected renderer changes.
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
