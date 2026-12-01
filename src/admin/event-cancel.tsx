import type { Context } from "hono";
import { eventKeyAllowed } from "../events/keys";
import { dbFor } from "./db";
import {
  eventNotFound,
  eventTransitionRefused,
  type RenderTransitionRefusal,
  writeUnavailable,
} from "./error-pages";
import type { QueuePreviewVars } from "./queue-preview";
import { NotFoundError, transitionEvent } from "./store";
import { ValidationError } from "./validation";
import { dispatchWriteBack } from "./writeback";

export async function submitEventCancel(
  c: Context<QueuePreviewVars>,
  key: string,
  renderRefusal?: RenderTransitionRefusal,
) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
  try {
    const { row, writeBack } = await transitionEvent(
      db,
      c.get("adminActor"),
      key,
      "cancelled",
      undefined,
    );
    if (writeBack) await dispatchWriteBack(c.env, writeBack, c.get("requestId"));
    return c.redirect(`/admin/events/${row.eventKey}`, 303);
  } catch (err) {
    if (err instanceof NotFoundError) return eventNotFound(c);
    if (err instanceof ValidationError) return eventTransitionRefused(c, key, err, renderRefusal);
    throw err;
  }
}
