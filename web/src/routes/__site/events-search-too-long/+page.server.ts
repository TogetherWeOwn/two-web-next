import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ locals }) => {
  const page = locals.sitePage;
  if (page?.kind !== "events-search-too-long") error(404);
  return { appUrl: page.appUrl };
};
