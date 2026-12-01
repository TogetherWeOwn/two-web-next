import { render } from "svelte/server";
import type { RenderEventEditorRefusal } from "../../../src/admin/event-editor-refusal";
import { EventFormFields } from "../../../src/admin/pages/event-form-fields";
import { EventStatusSection } from "../../../src/admin/pages/event-form-status";
import appTemplate from "../app.html?raw";
import AdminEventEditorRefusal from "./AdminEventEditorRefusal.svelte";

export const renderEventEditorRefusal: RenderEventEditorRefusal = async (row, values, errors) => {
  const document = await render(AdminEventEditorRefusal, {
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
};
