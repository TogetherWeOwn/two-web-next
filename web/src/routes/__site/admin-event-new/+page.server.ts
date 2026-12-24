import { error } from "@sveltejs/kit";
import { buildEventCreateView } from "../../../../../src/admin/kit-event-create";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ locals }) => {
  const page = locals.sitePage;
  if (page?.kind !== "admin-event-new") error(404);
  return buildEventCreateView(page.values, page.errors);
};
