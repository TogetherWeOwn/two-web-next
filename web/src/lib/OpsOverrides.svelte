<script lang="ts">
import type { OpsOverridesPanel } from "../../../src/admin/ops-overrides";
import AdminShell from "./AdminShell.svelte";

let { panel }: { panel?: OpsOverridesPanel } = $props();

const record = $derived(panel?.record);
</script>

{#snippet stored(value: string | null, absent: string)}
  {#if value === null}<em>{absent}</em>{:else}<code>{value}</code>{/if}
{/snippet}

<svelte:head>
  {#if panel}<link rel="stylesheet" href="/operator-overrides-theme.css" />{/if}
</svelte:head>

<AdminShell
  title={panel ? "Operator overrides" : "Operator access required"}
  audience="control-token holders only"
  watchAuth={false}
>
  {#if panel}
    <section class="ops-overrides">
      <p class="strap">Read-only · PUT API-only and security-gated</p>
      <h1>Operator overrides</h1>
      {#if record}
        <dl class="facts">
          <div>
            <dt>Record epoch</dt>
            <dd>{record.epoch}</dd>
          </div>
          <div>
            <dt>Reported enforcement</dt>
            <dd>{record.enforcement}</dd>
          </div>
          <div>
            <dt>Snapshot (UTC)</dt>
            <dd><time datetime={panel.observedAt}>{panel.observedAt}</time></dd>
          </div>
        </dl>
        <p>This snapshot does not confirm runtime application.</p>
        {#if record.settings.every(({ override }) => override === null)}
          <p>No overrides are set.</p>
        {/if}
        {#if record.settings.length}
          <table class="admin-table">
            <caption>Operator record</caption>
            <thead>
              <tr>
                <th scope="col">Setting</th>
                <th scope="col">Override</th>
                <th scope="col">Baseline</th>
              </tr>
            </thead>
            <tbody>
              {#each record.settings as { name, override, baseline } (name)}
                <tr>
                  <th scope="row"><code>{name}</code></th>
                  <td>{@render stored(override, "not set")}</td>
                  <td>{@render stored(baseline, "not reported")}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      {:else}
        <div class="notice" role="status">
          <h2>Operator record unavailable</h2>
          <p>No cached record. Check bot availability; reload with your bearer header.</p>
        </div>
      {/if}
      <h2>Freshness and staleness</h2>
      <p>No auto-refresh; open tabs can be arbitrarily stale. Reload with your bearer header.</p>
      <p>
        Runtime polling is configured separately and this page cannot show whether it is on. When
        on, it polls every 15 seconds. The last-good limit of 300 seconds is checked only when a
        later poll completes, so an unrefreshed record can stay in effect longer; outages can
        delay updates.
      </p>
    </section>
  {:else}
    <section>
      <h1>Operator access required</h1>
      <p>Control bearer required, not a Discord session. Never put tokens in URLs.</p>
    </section>
  {/if}
</AdminShell>
