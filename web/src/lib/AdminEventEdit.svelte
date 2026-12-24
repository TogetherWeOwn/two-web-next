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

<style>
  .event-editor {
    border-color: var(--color-hair2);
    overflow-wrap: anywhere;
  }

  .event-editor :global {
    h1, .editor-status h2 {
      margin-block: 0 var(--space-3);
      font-family: var(--font-display);
      font-weight: var(--font-weight-display);
      line-height: var(--leading-heading);
    }

    .notice[data-admin-validation-summary] {
      padding: var(--space-3) var(--space-4);
      background: var(--color-danger-bg);
      border-inline-start-color: var(--color-danger);
      border-radius: var(--radius-s);
    }

    .notice[data-admin-validation-summary] p {
      margin: 0;
      font-weight: var(--font-weight-semibold);
    }

    .notice[data-admin-validation-summary] ul {
      margin-block: var(--space-2) 0;
      padding-inline-start: var(--space-5);
    }

    .editor-status {
      padding: var(--space-4);
      background: var(--color-lobby-raised);
      border: 1px solid var(--color-hair2);
      border-radius: var(--radius-m);
    }

    .editor-status h2 {
      font-size: var(--text-title);
    }

    .editor-actions {
      flex-wrap: wrap;
      align-items: flex-start;
      gap: var(--space-3);
    }

    .editor-status .editor-actions {
      margin-block-start: 0;
    }

    .editor-action, .editor-status .rsvp-review summary,
    .editor-status .rsvp-review .btn {
      min-height: 44px;
      padding: var(--space-2) var(--space-3);
      border: 1px solid var(--color-lobby-line);
      border-radius: var(--radius-s);
      background: var(--color-lobby-surface);
      color: var(--color-lobby-ink);
      font: var(--font-weight-semibold) var(--text-small) / var(--leading-body) var(--font-ui);
      letter-spacing: normal;
      text-decoration-line: none;
      text-transform: none;
      cursor: pointer;
    }

    .editor-action {
      display: inline-flex;
      align-items: center;
    }

    .editor-action.primary {
      border-color: transparent;
      background: var(--color-lobby-accent);
      color: var(--color-lobby-on-accent);
    }

    .editor-action.primary:hover {
      background: var(--color-accent-hi);
    }

    .editor-action.quiet {
      border-color: transparent;
      background: transparent;
      color: var(--color-lobby-muted);
      text-decoration-line: underline;
    }

    .editor-action.quiet:hover {
      color: var(--color-lobby-ink);
    }

    .editor-action.danger, .editor-status .rsvp-review .btn {
      border-color: var(--color-danger);
      color: var(--color-danger);
      background: var(--color-danger-bg);
    }

    :is(.editor-action):not(.primary):hover,
    .editor-status .rsvp-review :is(summary, .btn):hover {
      text-decoration-line: underline;
    }

    .admin-table :is(th, td) {
      overflow-wrap: normal;
      word-break: normal;
    }

    .editor-status .rsvp-review {
      flex-basis: 100%;
    }

    .editor-status .rsvp-review[open] {
      border-color: var(--color-hair2);
      background: var(--color-lobby-surface);
    }

    .editor-status .rsvp-review-id {
      color: var(--color-lobby-muted);
    }

    :focus-visible {
      outline: var(--focus-width) solid var(--color-lobby-focus);
      outline-offset: var(--focus-offset);
    }
  }
</style>
