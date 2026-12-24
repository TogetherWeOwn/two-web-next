import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ locals }) => {
  const page = locals.sitePage;
  if (page?.kind !== "rsvp-refusal") error(404);
  return { title: page.title, message: page.message, returnPath: page.returnPath };
};
