import { type Context } from "../http/context";
import type { Db } from "../db/index";
import { renderSitePage } from "../site-page";
import { eventNotFound } from "./error-pages";
import { eventValues } from "./event-update";
import type { QueuePreviewVars } from "./queue-preview";
import { getEvent } from "./store";

export async function eventEditorRefused(
  c: Context<QueuePreviewVars>,
  db: Db,
  key: string,
  errors: Record<string, string>,
) {
  const row = await getEvent(db, key);
  if (!row) return eventNotFound(c);
  const values = await eventValues(row);
  return c.html(renderSitePage({ kind: "admin-event-edit", row, values, errors }), 422);
}
