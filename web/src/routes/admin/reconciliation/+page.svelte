<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import { resolutionLabel } from "./labels";
import type { PageProps } from "./$types";
let { data }: PageProps = $props();
</script>

<AdminShell title="Reconciliation">
  <section aria-labelledby="reconciliation-heading">
    <p class="admin-back"><a href="/admin">Back to the dashboard</a></p>
    <h1 id="reconciliation-heading">Reconciliation</h1>
    <p class="hint">This view shows recorded intents only. Some unconfirmed bot changes may not
      appear here. Check Discord independently before recording a resolution.</p>
    {#each [false, true] as resolved (resolved)}
      {@const id = resolved ? "reconciliation-resolved" : "reconciliation-open"}
      {@const hintId = `${id}-scroll-hint`}
      {@const records = resolved ? data.resolved : data.open}
      <h2 {id}>{resolved ? "Recently resolved" : "Open intents"}</h2>
      {#if records.length}
        <p id={hintId}>Focus the table and use the arrow keys to scroll sideways.</p>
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
                  <td><a href={`/admin/reconciliation/${encodeURIComponent(row.idempotencyKey)}`}>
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
        <p class="hint">No {resolved ? "resolved" : "open"} intents recorded.</p>
      {/if}
    {/each}
  </section>
</AdminShell>
