import type { RequestHandler } from "@sveltejs/kit";
import { renderEventEditorRefusal } from "#lib/admin-event-editor-refusal.server.ts";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ locals }) => {
  if (!locals.runAdminEventEditorAction) {
    throw new Error("Admin duplicate endpoint reached without admission");
  }
  return locals.runAdminEventEditorAction(renderEventEditorRefusal);
};
