import type { RequestHandler } from "@sveltejs/kit";

export const serveAdminRsvpForm: RequestHandler = ({ locals }) => {
  if (!locals.runAdminRsvpForm) throw new Error("Admin RSVP endpoint reached without admission");
  return locals.runAdminRsvpForm();
};
