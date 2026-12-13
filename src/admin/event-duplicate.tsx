import type { Context } from "hono";
import { eventKeyAllowed } from "../events/keys";
import { dbFor } from "./db";
import { eventNotFound, writeUnavailable } from "./error-pages";
import { type RenderEventEditorRefusal, eventEditorRefused } from "./event-editor-refusal";
import type { QueuePreviewVars } from "./queue-preview";
import { duplicateEvent, NotFoundError } from "./store";
import { ValidationError } from "./validation";

export async function submitEventDuplicate(
  c: Context<QueuePreviewVars>,
  key: string,
  renderRefusal?: RenderEventEditorRefusal,
) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
  try {
    const { row } = await duplicateEvent(db, c.get("adminActor"), key);
    return c.redirect(`/admin/events/${row.eventKey}`, 303);
  } catch (err) {
    if (err instanceof NotFoundError) return eventNotFound(c);
    if (!(err instanceof ValidationError)) throw err;
    return await eventEditorRefused(c, db, key, err.fields, renderRefusal);
  }
}
