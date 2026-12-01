<script lang="ts">
import AdminShell from "./AdminShell.svelte";

let {
  title,
  editorHtml,
  statusHtml,
}: {
  title: string;
  editorHtml: string;
  statusHtml: string;
} = $props();

// Reuse the editor's progressive enhancements without a hydration payload.
const editorScripts =
  '<script type="module" src="/islands/admin-event-text-limits.js"></' +
  "script>" +
  '<script src="/islands/admin-save-baseline.js" defer></' +
  "script>" +
  '<script src="/islands/admin-event-editor.js" defer></' +
  "script>";
</script>

<AdminShell title={`Edit ${title}`} watchAuth={false}>
  <section>
    <h1>Edit {title}</h1>
    <!-- These leaves use the same escaped renderers as the Hono editor. -->
    {@html editorHtml}
    {@html statusHtml}
  </section>
  {@html editorScripts}
</AdminShell>
