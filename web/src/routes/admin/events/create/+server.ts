import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const GET: RequestHandler = () =>
  new Response("", { status: 301, headers: { location: "/admin/events/new" } });
