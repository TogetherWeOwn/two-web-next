import type { RequestHandler } from "@sveltejs/kit";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ locals }) => {
  if (!locals.runAdminCancel) throw new Error("Admin cancel endpoint reached without admission");
  return locals.runAdminCancel();
};
