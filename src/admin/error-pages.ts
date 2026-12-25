import { type Context } from "../http/context";
import { prefersHtmlError, varyAccept } from "../errors";
import { bufferedMemberHtml } from "../member-reads";
import { type AdminErrorPage, renderSitePage } from "../site-page";
import type { QueuePreviewVars } from "./queue-preview";
import type { ValidationError } from "./validation";

export function errorPage(
  c: Context<QueuePreviewVars>,
  // Hono's text/html helpers only accept literal status codes.
  status: 404 | 422 | 503,
  page: Omit<AdminErrorPage, "kind">,
) {
  c.status(status);
  return bufferedMemberHtml(c, renderSitePage({ kind: "admin-error", ...page }), status);
}

export function writeUnavailable(c: Context<QueuePreviewVars>) {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  if (prefersHtmlError(c)) return errorPage(c, 503, { heading: "Admin temporarily unavailable" });
  return c.text("Admin temporarily unavailable", 503);
}

export function eventNotFound(c: Context<QueuePreviewVars>) {
  return errorPage(c, 404, { heading: "Event not found" });
}

export function eventTransitionRefused(
  c: Context<QueuePreviewVars>,
  key: string,
  { fields }: ValidationError,
) {
  return errorPage(c, 422, {
    heading: "That transition is not allowed",
    detail: fields.status ?? fields.ends_at ?? fields.dates ?? fields.rsvp_open,
    recovery: [
      { href: `/admin/events/${key}`, label: "Back to the event" },
      { href: "/admin/events", label: "Back to events" },
    ],
  });
}
