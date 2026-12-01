import type { Context } from "hono";
import type { Db } from "../db/index";
import { eventNotFound } from "./error-pages";
import { eventValues } from "./event-update";
import { EventFormPage } from "./pages";
import type { QueuePreviewVars } from "./queue-preview";
import { type EventRow, getEvent } from "./store";

export type RenderEventEditorRefusal = (
  row: EventRow,
  values: Record<string, unknown>,
  errors: Record<string, string>,
) => Promise<Response>;

export async function eventEditorRefused(
  c: Context<QueuePreviewVars>,
  db: Db,
  key: string,
  errors: Record<string, string>,
  renderRefusal?: RenderEventEditorRefusal,
) {
  const row = await getEvent(db, key);
  if (!row) return eventNotFound(c);
  const values = await eventValues(row);
  if (renderRefusal) return await renderRefusal(row, values, errors);
  c.status(422);
  return c.html(<EventFormPage mode="edit" row={row} values={values} errors={errors} />);
}
