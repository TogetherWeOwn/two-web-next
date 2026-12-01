import type { RequestHandler } from "@sveltejs/kit";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ locals }) => {
  if (!locals.runAdminFeaturedUnpublish) {
    throw new Error("Admin featured unpublish endpoint reached without admission");
  }
  return locals.runAdminFeaturedUnpublish();
};
