import { Context } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { badRequest, internalErrorHandler } from "../errors";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import { dbFor } from "./db";
import { type RenderTransitionRefusal, writeUnavailable } from "./error-pages";
import { submitEventCancel } from "./event-cancel";
import { submitEventDuplicate } from "./event-duplicate";
import type { RenderEventEditorRefusal } from "./event-editor-refusal";
import { submitEventPublish } from "./event-publish";
import { submitEventRsvp } from "./event-rsvp";
import { submitEventUpdate } from "./event-update";
import { parsedForm } from "./form";
import {
  ADMIN_EVENT_CANCEL_FORM_PATH,
  ADMIN_EVENT_CREATE_FORM_PATH,
  ADMIN_EVENT_DUPLICATE_FORM_PATH,
  ADMIN_EVENT_PUBLISH_FORM_PATH,
  ADMIN_EVENT_RSVP_REOPEN_FORM_PATH,
  ADMIN_EVENT_UPDATE_FORM_PATH,
  adminFormPath,
  isKitAdminRsvpForm,
} from "./kit-serving";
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
const capEventAction = requestBodyLimit<QueuePreviewVars>("action");

// The Kit hook has already admitted the origin and moderator.
export async function fetchKitEventForm(
  request: Request,
  env: Env,
  actor: Actor,
  requestId: string,
  renderRefusal?: { editor?: RenderEventEditorRefusal; cancel?: RenderTransitionRefusal },
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const route = adminFormPath(pathname);
  if (
    request.method !== "POST" ||
    (route !== ADMIN_EVENT_CREATE_FORM_PATH &&
      route !== ADMIN_EVENT_UPDATE_FORM_PATH &&
      route !== ADMIN_EVENT_PUBLISH_FORM_PATH &&
      route !== ADMIN_EVENT_CANCEL_FORM_PATH &&
      route !== ADMIN_EVENT_DUPLICATE_FORM_PATH &&
      !isKitAdminRsvpForm(route))
  ) {
    return new Response(null, { status: 404 });
  }

  const c = new Context<QueuePreviewVars>(request, { env, path: pathname });
  c.set("requestId", requestId);
  c.set("adminActor", actor);
  try {
    const cap =
      route === ADMIN_EVENT_CREATE_FORM_PATH || route === ADMIN_EVENT_UPDATE_FORM_PATH
        ? capEventForm
        : capEventAction;
    const overCap = await cap(c, async () => {});
    if (overCap) return overCap;
    const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
    if (limited) return limited;
    if (route === ADMIN_EVENT_CREATE_FORM_PATH) return await submitEventCreate(c);
    const key = pathname.split("/")[3] ?? "";
    if (route === ADMIN_EVENT_PUBLISH_FORM_PATH)
      return await submitEventPublish(c, key, renderRefusal?.editor);
    if (route === ADMIN_EVENT_CANCEL_FORM_PATH)
      return await submitEventCancel(c, key, renderRefusal?.cancel);
    if (route === ADMIN_EVENT_DUPLICATE_FORM_PATH)
      return await submitEventDuplicate(c, key, renderRefusal?.editor);
    if (isKitAdminRsvpForm(route))
      return await submitEventRsvp(c, key, route === ADMIN_EVENT_RSVP_REOPEN_FORM_PATH);
    return await submitEventUpdate(c, key);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return internalErrorHandler(error, c, route);
  }
}
