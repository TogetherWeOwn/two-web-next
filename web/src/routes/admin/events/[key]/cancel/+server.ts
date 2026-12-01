import type { RequestHandler } from "@sveltejs/kit";
import { render } from "svelte/server";
import appTemplate from "../../../../../app.html?raw";
import AdminEventTransitionRefusal from "#lib/AdminEventTransitionRefusal.svelte";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ locals }) => {
  if (!locals.runAdminCancel) throw new Error("Admin cancel endpoint reached without admission");
  return locals.runAdminCancel(async (props) => {
    const document = await render(AdminEventTransitionRefusal, { props });
    return new Response(
      appTemplate.replace(/%sveltekit\.(head|body)%/g, (_, part) =>
        part === "head" ? document.head : document.body,
      ),
      { status: 422, headers: { "content-type": "text/html; charset=UTF-8" } },
    );
  });
};
