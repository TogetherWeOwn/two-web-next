import type { Context } from "hono";
import { badRequest } from "../errors";
import { eventKeyAllowed } from "../events/keys";
import { dbFor } from "./db";
import { eventNotFound, eventTransitionRefused, writeUnavailable } from "./error-pages";
import { eventValues } from "./event-update";
import { parsedForm } from "./form";
import { EventFormPage } from "./pages";
import type { QueuePreviewVars } from "./queue-preview";
import { type EventRow, getEvent, NotFoundError, transitionEvent } from "./store";
import { ValidationError } from "./validation";
import { dispatchWriteBack } from "./writeback";

export type RenderPublishRefusal = (
  row: EventRow,
  values: Record<string, unknown>,
  errors: Record<string, string>,
) => Promise<Response>;

export async function submitEventPublish(
  c: Context<QueuePreviewVars>,
  key: string,
  renderRefusal?: RenderPublishRefusal,
) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
  const body = await parsedForm(c);
  if (!body) return badRequest(c);
  const fromReview = body.review === "1";
  const reviewedUpdatedAt = fromReview
    ? typeof body.reviewed_updated_at === "string"
      ? body.reviewed_updated_at
      : ""
    : undefined;
  try {
    const { row, writeBack } = await transitionEvent(
      db,
      c.get("adminActor"),
      key,
      "published",
      reviewedUpdatedAt,
    );
    if (writeBack) await dispatchWriteBack(c.env, writeBack, c.get("requestId"));
    return c.redirect(
      fromReview ? `/e/${row.eventKey}?published=1` : `/admin/events/${row.eventKey}`,
      303,
    );
  } catch (err) {
    if (err instanceof NotFoundError) return eventNotFound(c);
    if (!(err instanceof ValidationError)) throw err;
    if (fromReview) {
      const { fields } = err;
      const reason = fields.reviewed_updated_at
        ? "stale"
        : fields.location
          ? "location"
          : fields.ends_at
            ? "ended"
            : fields.dates
              ? "dates"
              : "status";
      // The public review route reads the latest saved draft after moderator
      // admission. Fixed query codes select the message.
      return c.redirect(`/e/${encodeURIComponent(key)}?review=1&publish_error=${reason}`, 303);
    }
    if (!err.fields.location) return eventTransitionRefused(c, key, err);
    // Let the moderator fix the location in the editor without JavaScript.
    const row = await getEvent(db, key);
    if (!row) return eventNotFound(c);
    const values = await eventValues(row);
    if (renderRefusal) return await renderRefusal(row, values, err.fields);
    c.status(422);
    return c.html(<EventFormPage mode="edit" row={row} values={values} errors={err.fields} />);
  }
}
