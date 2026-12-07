<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import { resolutionLabel, resolutions } from "../labels";
import type { PageProps } from "./$types";
let { data }: PageProps = $props();
const row = $derived(data.row);
</script>

<AdminShell title="Reconciliation detail">
  <section aria-labelledby="reconciliation-heading">
    <a class="back-link" href="/admin/reconciliation">Back to reconciliation</a>
    <div class="record-heading">
      <h1 id="reconciliation-heading">{row.verb}</h1>
      <span class="record-status" class:open={!row.resolvedAt}>
        {row.resolvedAt ? "Resolved" : "Open"}
      </span>
    </div>
    {#if row.resolvedAt}
      <p class="record-note">Read-only. Resolved keys stay as audit evidence.</p>
    {:else}
      <p class="investigation-note">
        Delivery was not confirmed. Check Discord independently before recording a resolution.
      </p>
    {/if}
    <dl>
      <dt>Intent key</dt><dd><code>{row.idempotencyKey}</code></dd>
      <dt>Subject</dt><dd>{row.subject ?? "—"}</dd>
      <dt>Attempts</dt><dd>{row.attempts}</dd>
      <dt>Last outcome</dt><dd>{row.lastCode ?? "—"}</dd>
      <dt>Last HTTP status</dt><dd>{row.lastStatus ?? "—"}</dd>
      {#each [["First recorded", row.firstSeenAt], ["Last attempt", row.lastAttemptAt], ["Resolved", row.resolvedAt]] as [label, date] (label)}
        {#if date instanceof Date}
          {@const iso = date.toISOString()}
          <dt>{label} (UTC)</dt><dd><time datetime={iso}>{iso.slice(0, 19).replace("T", " ")}</time></dd>
        {/if}
      {/each}
      {#if row.resolvedAt}
        <dt>Recorded resolution</dt><dd>{resolutionLabel(row.resolution)}</dd>
      {/if}
    </dl>
    {#if !row.resolvedAt}
      <form method="post" action={`/admin/reconciliation/${encodeURIComponent(row.idempotencyKey)}`}>
        <label for="reconciliation-resolution">Resolution</label>
        <select id="reconciliation-resolution" name="resolution"
          aria-describedby="reconciliation-resolution-hint" required>
          <option value="">Choose a resolution</option>
          {#each Object.entries(resolutions) as [value, label] (value)}
            <option {value}>{label}</option>
          {/each}
        </select>
        <p class="record-note" id="reconciliation-resolution-hint">
          Records your conclusion without sending or retrying the change.
        </p>
        <button type="submit">Stamp resolved</button>
      </form>
    {/if}
  </section>
</AdminShell>

<style>
  section {
    border-color: var(--color-hair2);
    padding-block: var(--space-4);
    color: var(--color-lobby-ink);
    font: var(--text-body) / var(--leading-body) var(--font-ui);
  }

  .back-link {
    display: inline-flex;
    align-items: center;
    min-block-size: var(--space-6);
    color: var(--color-lobby-accent);
    font-size: var(--text-small);
    text-underline-offset: 0.25em;
  }

  .back-link:hover {
    color: var(--color-accent-hi);
  }

  .record-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
    margin-block-start: var(--space-3);
  }

  h1 {
    margin: 0;
    font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
    letter-spacing: var(--tracking-h3);
    overflow-wrap: anywhere;
  }

  .record-status {
    padding: var(--space-1) var(--space-3);
    border-radius: var(--radius-pill);
    background: var(--color-g3);
    color: var(--color-lobby-muted);
    font-size: var(--text-small);
    font-weight: var(--font-weight-semibold);
  }

  .record-status.open, .investigation-note {
    background: var(--color-warn-bg);
    color: var(--color-warn);
  }

  .record-note, .investigation-note {
    margin-block: var(--space-2) 0;
    font-size: var(--text-small);
  }

  .record-note {
    color: var(--color-lobby-muted);
  }

  .investigation-note {
    padding: var(--space-2) var(--space-3);
    border-inline-start: var(--space-1) solid var(--color-warn);
    border-radius: var(--radius-s);
  }

  dl {
    display: grid;
    grid-template-columns: minmax(0, 8.5rem) minmax(0, 1fr);
    gap: var(--space-1) var(--space-3);
    margin-block: var(--space-4);
    padding: var(--space-3);
    border: 1px solid var(--color-hair2);
    border-radius: var(--radius-m);
    background: var(--color-lobby-raised);
    font-size: var(--text-small);
  }

  dt {
    color: var(--color-lobby-muted);
  }

  dt, dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  code, time {
    font-family: var(--font-data);
  }

  form {
    max-inline-size: 24rem;
  }

  label {
    display: block;
    margin-block-end: var(--space-1);
    font-weight: var(--font-weight-semibold);
  }

  select, button {
    min-block-size: calc(var(--space-8) + var(--space-2));
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-s);
    font: inherit;
  }

  select {
    inline-size: 100%;
    background: var(--color-lobby-raised);
    border: 1px solid var(--color-lobby-line);
    color: var(--color-lobby-ink);
  }

  button {
    margin-block-start: var(--space-3);
    background: var(--color-lobby-accent);
    border: 1px solid transparent;
    color: var(--color-lobby-on-accent);
    font-weight: var(--font-weight-semibold);
    cursor: pointer;
  }

  button:hover {
    background: var(--color-accent-hi);
  }

  :is(a, select, button):focus-visible {
    outline: var(--focus-width) solid var(--color-lobby-focus);
    outline-offset: var(--focus-offset);
  }

  @media (forced-colors: active) {
    :is(a, select, button):focus-visible {
      outline-color: Highlight;
    }
  }
</style>
