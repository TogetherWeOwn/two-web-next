import type { RequestHandler } from "@sveltejs/kit";
import { render } from "svelte/server";
import { EventFormFields } from "../../../../../../../src/admin/pages/event-form-fields";
import { EventStatusSection } from "../../../../../../../src/admin/pages/event-form-status";
import appTemplate from "../../../../../app.html?raw";
import AdminEventPublishRefusal from "#lib/AdminEventPublishRefusal.svelte";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ locals }) => {
  if (!locals.runAdminPublish) throw new Error("Admin publish endpoint reached without admission");
  return locals.runAdminPublish(async (row, values, errors) => {
    const document = await render(AdminEventPublishRefusal, {
      props: {
        title: row.title,
        editorHtml: String(
          EventFormFields({
            mode: "edit",
            row,
            values,
            errors,
            action: `/admin/events/${row.eventKey}`,
          }),
        ),
        statusHtml: String(EventStatusSection({ row })),
      },
    });
    return new Response(
      appTemplate.replace(/%sveltekit\.(head|body)%/g, (_, part) =>
        part === "head" ? document.head : document.body,
      ),
      { status: 422, headers: { "content-type": "text/html; charset=UTF-8" } },
    );
  });
};
