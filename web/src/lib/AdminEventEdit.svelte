<script lang="ts">
import type { EventEditorView } from "../../../src/admin/kit-event-edit";
import AdminEventFields from "./AdminEventFields.svelte";
import AdminEventRoster from "./AdminEventRoster.svelte";
import AdminEventStatus from "./AdminEventStatus.svelte";
import AdminFormNotice from "./AdminFormNotice.svelte";
import AdminShell from "./AdminShell.svelte";

let { view, restoredWrite = false }: { view: EventEditorView; restoredWrite?: boolean } = $props();
const action = $derived(`/admin/events/${view.key}`);
// A component-level <script> is Svelte's own; the island tags ride {@html}.
const islands =
  '<script type="module" src="/islands/admin-event-text-limits.js"></' +
  "script>" +
  '<script src="/islands/admin-save-baseline.js" defer></' +
  "script>" +
  '<script src="/islands/admin-event-editor.js" defer></' +
  "script>";
</script>

<AdminShell
  {restoredWrite}
  title={`Edit ${view.title}`}
  watchAuth={!view.hasErrors || view.saveRefused !== undefined}
>
<section class="event-editor">
  <h1>Edit {view.title}</h1>
  {#if view.savedNotice}
    <p class="notice" role="status" data-testid="event-saved-review">
      Saved. <a class="link" href={`/e/${encodeURIComponent(view.key)}?review=1`}>Review the saved event before publishing</a>
    </p>
  {/if}
  <AdminFormNotice
    errors={view.errors}
    kind="event"
    mode="edit"
    refused={view.saveRefused && { ...view.saveRefused, latestHref: action }}
  />
  <form method="post" {action} data-event-editor="" data-event-draft={view.isDraft ? "" : undefined}>
    <input type="hidden" name="saved_baseline" value={view.values.saved_baseline ?? ""} />
    <AdminEventFields values={view.values} errors={view.errors} />
    {#if view.seriesNote}
      <p class="hint" data-testid="series-info">{view.seriesNote}</p>
    {/if}
    <div class="actions editor-actions">
      <button type="submit" class="btn editor-action primary" data-testid="save-event">Save</button>
      <a class="editor-action quiet" href="/admin/events">Cancel</a>
    </div>
  </form>
  <p data-admin-save-status="" role="status" aria-live="polite" aria-atomic="true"></p>
  <AdminEventStatus {view} />
  {#if view.roster}
    <AdminEventRoster roster={view.roster} />
  {:else if view.rosterHiddenNotice}
    <section aria-label="RSVP roster" data-testid="roster-hidden-notice">
      <h2>RSVPs</h2>
      {#if view.saveRefused}
        <p class="notice">
          The RSVP roster is hidden because this save was refused. No RSVP data has changed.
          <a href={action} target="_blank" rel="noopener">Open the latest version</a> to see the roster.
        </p>
      {:else}
        <p class="notice">
          The RSVP roster is hidden here because this save was refused. No RSVP data has changed —
          every response is still recorded. <a href={action}>Reload the edit page</a> to show the
          roster again. Reloading discards the unsaved edits currently shown, so fix the highlighted
          fields and save first if you want to keep them.
        </p>
      {/if}
    </section>
  {/if}
  {@html islands}
</section>
</AdminShell>
