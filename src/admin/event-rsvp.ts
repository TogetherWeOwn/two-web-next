import { type Context } from "../http/context";
import { eventKeyAllowed } from "../events/keys";
import { dbFor } from "./db";
import { eventNotFound, eventTransitionRefused, writeUnavailable } from "./error-pages";
import type { QueuePreviewVars } from "./queue-preview";
import { NotFoundError, setRsvpOpen } from "./store";
import { ValidationError } from "./validation";
import { dispatchWriteBack } from "./writeback";

export async function submitEventRsvp(c: Context<QueuePreviewVars>, key: string, open: boolean) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
  try {
    const { row, writeBack } = await setRsvpOpen(db, c.get("adminActor"), key, open);
    if (writeBack) await dispatchWriteBack(c.env, writeBack, c.get("requestId"));
    return c.redirect(`/admin/events/${row.eventKey}`, 303);
  } catch (error) {
    if (error instanceof NotFoundError) return eventNotFound(c);
    if (error instanceof ValidationError) return eventTransitionRefused(c, key, error);
    throw error;
  }
}
