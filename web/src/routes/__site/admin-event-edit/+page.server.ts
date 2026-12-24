import { error } from "@sveltejs/kit";
import { refusedEventEditorView } from "../../../../../src/admin/kit-event-edit";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ locals }) => {
  const page = locals.sitePage;
  if (page?.kind !== "admin-event-edit") error(404);
  return { view: refusedEventEditorView(page) };
};
