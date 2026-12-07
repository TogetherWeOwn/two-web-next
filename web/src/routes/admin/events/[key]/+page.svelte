<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import { eventValidationSummary } from "../../../../../../src/admin/form-errors";
import type { PageProps } from "./$types";

// Markup contract of EventFormPage mode="edit"
// (src/admin/pages/event-form-page.tsx + event-form-fields.tsx,
// event-form-status.tsx, event-form-roster.tsx): the validation notice,
// field ids/names, edit-only series note, save/cancel actions, status
// buttons, roster search/sort/table/paging and the two progressive islands
// are shared, so the existing admin edit E2E selectors still apply when this
// route owns traffic. Values and field errors arrive from the load in the
// Hono eventValues shape (retained input, per-field messages, empty on a
// fresh GET). The edit and transition forms submit to the shared controllers
// with or without JavaScript. The text-limit and editor islands enhance them
// when JavaScript runs. The pause review and read-only roster arrive as escaped
// server HTML via load data, using the same renderers as Hono. Injecting them
// via {@html} avoids duplicating their markup in the Kit bundles. Native GET
// roster controls need no client handlers; the parity test fails on drift.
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

    /* The :is() wrapper keeps this selector clear of the source guard against event directives. */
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
