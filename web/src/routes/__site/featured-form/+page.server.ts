import { error } from "@sveltejs/kit";
import { featuredFormView } from "../../../../../src/admin/kit-featured-edit";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ locals }) => {
  const page = locals.sitePage;
  if (page?.kind !== "featured-form") error(404);
  return { form: featuredFormView(page) };
};
