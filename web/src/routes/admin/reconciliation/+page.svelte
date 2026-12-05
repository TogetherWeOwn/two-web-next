<script lang="ts">
// Adapted from the reconciliation screens in PR #2033 by Rick7C2.
import AdminShell from "#lib/AdminShell.svelte";
import { resolutionLabel } from "./labels";
import type { PageProps } from "./$types";
let { data }: PageProps = $props();
</script>

<AdminShell title="Reconciliation">
  <div class="reconciliation-index">
    <p class="back"><a href="/admin" class="reconciliation-focus">Back to the dashboard</a></p>
    <h1>Reconciliation</h1>
    <p class="guidance">This view shows recorded intents only. Some unconfirmed bot changes may not
      appear here. Check Discord independently before recording a resolution.</p>
    {#each [false, true] as resolved (resolved)}
      {@const id = resolved ? "reconciliation-resolved" : "reconciliation-open"}
      {@const hintId = `${id}-scroll-hint`}
      {@const records = resolved ? data.resolved : data.open}
      <h2 {id}>{resolved ? "Recently resolved" : "Open intents"}</h2>
      {#if records.length}
        <p class="scroll-hint" id={hintId}>Focus the table and use the arrow keys to scroll sideways.</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex: the scroll region is keyboard-focusable so keyboard users can scroll the table on narrow screens (axe scrollable-region-focusable). -->
        <div
          class="admin-table-scroll"
          role="region"
          aria-labelledby={id}
          aria-describedby={hintId}
          tabindex="0"
        >
          <table class="admin-table">
            <thead><tr>
              <th scope="col">Change</th>
              <th scope="col">{resolved ? "Resolved (UTC)" : "First recorded (UTC)"}</th>
              <th scope="col">Subject</th>
              <th scope="col">{resolved ? "Resolution" : "Last outcome"}</th>
            </tr></thead>
            <tbody>
              {#each records as row (row.idempotencyKey)}
                {@const iso = (row.resolvedAt ?? row.firstSeenAt).toISOString()}
                <tr>
                  <td><a href={`/admin/reconciliation/${encodeURIComponent(row.idempotencyKey)}`} class="reconciliation-focus">
                    {row.verb}<span class="sr-only">: {row.idempotencyKey}</span>
                  </a></td>
                  <td class="admin-chronology"><time datetime={iso}>{iso.slice(0, 19).replace("T", " ")}</time></td>
                  <td>{row.subject ?? "—"}</td>
                  <td>{resolved ? resolutionLabel(row.resolution) : (row.lastCode ?? "—")}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p class="empty">No {resolved ? "resolved" : "open"} intents recorded.</p>
      {/if}
    {/each}
  </div>
</AdminShell>

<style>
  .reconciliation-index {
    container-type: inline-size;
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  .back, .guidance {
    margin-block: 0 var(--space-4);
  }

  h1 {
    margin-block: 0 var(--space-3);
    font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
    letter-spacing: var(--tracking-h3);
  }

  h2 {
    margin-block: var(--space-6) var(--space-2);
    font-size: var(--text-body);
    font-weight: var(--font-weight-semibold);
  }

  .guidance, .empty, .scroll-hint {
    color: var(--color-lobby-muted);
  }

  .empty, .scroll-hint {
    margin-block: 0 var(--space-2);
  }

  @container (width >= calc(32rem + 2px)) {
    .scroll-hint {
      display: none;
    }
  }

  a {
    color: var(--color-accent, var(--color-lobby-accent));
    text-underline-offset: 0.18em;
  }

  .admin-table-scroll {
    border: 1px solid var(--color-hair2);
    border-radius: var(--radius-m);
    scrollbar-color: var(--color-lobby-line) var(--color-lobby-surface);
  }

  .admin-table-scroll:focus-visible {
    outline: var(--focus-width) solid var(--color-lobby-focus);
    outline-offset: var(--focus-offset);
  }

  .admin-table {
    min-inline-size: 32rem;
    border-collapse: separate;
    border-spacing: 0;
  }

  .admin-table :is(th, td) {
    padding: var(--space-2) var(--space-3);
    border-color: var(--color-hair2);
  }

  .admin-table tbody tr:last-child td {
    border-block-end: 0;
  }

  th {
    background: var(--color-lobby-raised);
    color: var(--color-lobby-muted);
    font: var(--font-weight-regular) var(--text-label) / var(--leading-label) var(--font-data);
    white-space: nowrap;
  }

  td {
    overflow-wrap: anywhere;
  }

  .admin-chronology {
    font-family: var(--font-data);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  :is(th, td):first-child {
    position: sticky;
    inset-inline-start: 0;
  }

  td:first-child {
    max-inline-size: 12rem;
    background: var(--color-lobby-surface);
  }

  @media (forced-colors: active) {
    .admin-table-scroll:focus-visible {
      outline-color: Highlight;
    }
  }
</style>
