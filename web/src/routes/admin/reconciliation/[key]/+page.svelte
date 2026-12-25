<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import { resolutionLabel, resolutions } from "../labels";
import type { PageProps } from "./$types";
let { data }: PageProps = $props();
const row = $derived(data.row);
</script>

<AdminShell title="Reconciliation detail">
  <section aria-labelledby="reconciliation-heading">
    <p class="admin-back"><a href="/admin/reconciliation">Back to reconciliation</a></p>
    <div class="admin-head">
      <h1 id="reconciliation-heading">{row.verb}</h1>
      <span class="record-status" class:open={!row.resolvedAt}>
        {row.resolvedAt ? "Resolved" : "Open"}
      </span>
    </div>
    {#if row.resolvedAt}
      <p class="hint">Read-only. Resolved keys stay as audit evidence.</p>
    {:else}
      <p class="investigation-note">
        Delivery was not confirmed. Check Discord independently before recording a resolution.
      </p>
    {/if}
    <dl class="record">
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
        <div class="field">
        <label for="reconciliation-resolution">Resolution</label>
        <select id="reconciliation-resolution" name="resolution"
          aria-describedby="reconciliation-resolution-hint" required>
          <option value="">Choose a resolution</option>
          {#each Object.entries(resolutions) as [value, label] (value)}
            <option {value}>{label}</option>
          {/each}
        </select>
        <p class="hint" id="reconciliation-resolution-hint">
          Records your conclusion without sending or retrying the change.
        </p>
        </div>
        <button type="submit" class="btn">Stamp resolved</button>
      </form>
    {/if}
  </section>
</AdminShell>
