import type { Context } from "hono";
import { prefersHtmlError, varyAccept } from "../errors";
import { bufferedMemberHtml } from "../member-reads";
import { ErrorPage, type RecoveryLink } from "./pages/shell";
import type { QueuePreviewVars } from "./queue-preview";
import type { ValidationError } from "./validation";

export function errorPage(
  c: Context<QueuePreviewVars>,
  // Hono's text/html helpers only accept literal status codes.
  status: 404 | 422 | 503,
  heading: string,
  detail?: string,
  recovery?: RecoveryLink[],
) {
  c.status(status);
  return bufferedMemberHtml(
    c,
    <ErrorPage heading={heading} detail={detail} recovery={recovery} />,
    status,
  );
}

export function writeUnavailable(c: Context<QueuePreviewVars>) {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  if (prefersHtmlError(c)) return errorPage(c, 503, "Admin temporarily unavailable");
  return c.text("Admin temporarily unavailable", 503);
}

export function eventNotFound(c: Context<QueuePreviewVars>) {
  return errorPage(c, 404, "Event not found");
}

export type TransitionRefusal = {
  heading: string;
  detail?: string;
  recovery: RecoveryLink[];
};

export type RenderTransitionRefusal = (refusal: TransitionRefusal) => Promise<Response>;

export function eventTransitionRefused(
  c: Context<QueuePreviewVars>,
  key: string,
  { fields }: ValidationError,
  renderRefusal?: RenderTransitionRefusal,
) {
  const refusal: TransitionRefusal = {
    heading: "That transition is not allowed",
    detail: fields.status ?? fields.ends_at ?? fields.dates ?? fields.rsvp_open,
    recovery: [
      { href: `/admin/events/${key}`, label: "Back to the event" },
      { href: "/admin/events", label: "Back to events" },
    ],
  };
  if (renderRefusal) return renderRefusal(refusal);
  return errorPage(c, 422, refusal.heading, refusal.detail, refusal.recovery);
}
