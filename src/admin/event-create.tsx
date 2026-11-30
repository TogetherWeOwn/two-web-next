import { Context } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { badRequest, internalErrorHandler } from "../errors";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import { dbFor } from "./db";
import { writeUnavailable } from "./error-pages";
import { parsedForm } from "./form";
import { ADMIN_EVENT_CREATE_FORM_PATH } from "./kit-serving";
import { EventFormPage } from "./pages";
import type { QueuePreviewVars } from "./queue-preview";
import { parseRecurrenceForm } from "./recurrence";
import { type Actor, createEvent } from "./store";
import { parseHumanEventForm, ValidationError } from "./validation";

export async function submitEventCreate(c: Context<QueuePreviewVars>) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);

  // Report errors from both parsers in one response.
  const errors: Record<string, string> = {};
  let input;
  let recurrence;
  try {
    input = parseHumanEventForm(values);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    Object.assign(errors, error.fields);
  }
  try {
    recurrence = parseRecurrenceForm(values);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    Object.assign(errors, error.fields);
  }
  if (Object.keys(errors).length > 0) {
    c.status(422);
    return c.html(<EventFormPage mode="new" values={values} errors={errors} />);
  }

  const { row } = await createEvent(db, c.get("adminActor"), input!, recurrence ?? null);
  return c.redirect(
    `/admin/events/${row.eventKey}${row.status === "draft" ? "?saved=1" : ""}`,
    303,
  );
}

const capEventForm = requestBodyLimit<QueuePreviewVars>("form");

// The Kit hook has already admitted the origin and moderator.
export async function fetchKitEventCreate(
  request: Request,
  env: Env,
  actor: Actor,
  requestId: string,
): Promise<Response> {
  const path = ADMIN_EVENT_CREATE_FORM_PATH;
  if (request.method !== "POST" || new URL(request.url).pathname !== path) {
    return new Response(null, { status: 404 });
  }

  const c = new Context<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  c.set("adminActor", actor);
  try {
    const overCap = await capEventForm(c, async () => {});
    if (overCap) return overCap;
    const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
    if (limited) return limited;
    return await submitEventCreate(c);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return internalErrorHandler(error, c, path);
  }
}
