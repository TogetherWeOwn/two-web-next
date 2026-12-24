<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import { eventValidationSummary } from "../../../../../../src/admin/form-errors";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const view = $derived(data.view);
const values = $derived(view.values ?? {});
const errors = $derived(view.errors ?? {});
const hasErrors = $derived(view.hasErrors ?? Object.keys(errors).length > 0);
const val = (name: string) => values[name] ?? "";
// A component-level <script> is Svelte's own; the island tags ride {@html}.
const textLimitsIsland =
  '<script type="module" src="/islands/admin-event-text-limits.js"></' + "script>";
const editorIsland =
  '<script src="/islands/admin-save-baseline.js" defer></' +
  "script>" +
  '<script src="/islands/admin-event-editor.js" defer></' +
  "script>";
</script>

<AdminShell restoredWrite={data.restoredWrite} title={`Edit ${view.title}`}>
<section class="event-editor">
  <h1>Edit {view.title}</h1>
  {#if view.savedNoticeHtml}{@html view.savedNoticeHtml}{/if}
  {#if hasErrors}
    <div class="notice" role="alert" tabindex="-1" data-testid="form-errors" data-admin-validation-summary="">
      <p>Check the highlighted fields and try again.</p>
      <ul>
        {#each eventValidationSummary(errors, "edit") as entry (entry.key)}
          <li>
            {#if entry.target}
              <a href={`#${entry.target}`}>{entry.label}: {entry.message}</a>
            {:else}
              {entry.message}
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
  <form
    method="post"
    action={`/admin/events/${data.view.key}`}
    data-event-editor=""
    data-event-draft={hasErrors ? "" : undefined}
  >
    <input type="hidden" name="saved_baseline" value={val("saved_baseline")} />
    {@html view.fieldsHtml}
    {#if view.seriesNote}
      <p class="hint" data-testid="series-info">{view.seriesNote}</p>
    {/if}
    <div class="actions editor-actions">
      <button type="submit" class="btn editor-action primary" data-testid="save-event">Save</button>
      <a class="editor-action quiet" href="/admin/events">Cancel</a>
    </div>
  </form>
  {@html '<p data-admin-save-status="" role="status" aria-live="polite" aria-atomic="true"></p>'}
  <section class="editor-status" aria-label="Status">
    <h2>Status: {view.status}</h2>
    <div class="actions rsvp-actions editor-actions">
      {#if view.showPublish}
        <a class="btn editor-action" href={`/e/${encodeURIComponent(view.key)}?review=1`} data-testid="review-event">Review before publishing</a>
        <form method="post" action={`/admin/events/${view.key}/publish`}>
          <button type="submit" class="btn editor-action primary" data-testid="publish-event">Publish</button>
        </form>
      {/if}
      {#if view.showCancel}
        <form method="post" action={`/admin/events/${view.key}/cancel`}>
          <button
            type="submit"
            class="link editor-action danger"
            data-testid="cancel-event"
            aria-label={`Cancel event ${view.title}`}>Cancel event</button
          >
        </form>
      {/if}
      {#if view.status === "draft" || view.status === "published" || view.status === "cancelled"}
        <form method="post" action={`/admin/events/${view.key}/duplicate`}>
          <button type="submit" class="link editor-action quiet" data-testid="duplicate-event">Duplicate as draft</button>
        </form>
      {/if}
      {#if view.rsvpAction === "rsvp-pause"}
        {@html view.pauseReviewHtml ?? ""}
      {:else if view.rsvpAction === "rsvp-reopen"}
        <form method="post" action={`/admin/events/${view.key}/rsvp-reopen`}>
          <button
            type="submit"
            class="link editor-action"
            data-testid="rsvp-reopen"
            aria-label={`Reopen RSVPs for ${view.title}`}>Reopen RSVPs</button
          >
        </form>
      {/if}
    </div>
  </section>
  {@html view.rosterHtml}
  {@html textLimitsIsland}
  {@html editorIsland}
</section>
</AdminShell>
