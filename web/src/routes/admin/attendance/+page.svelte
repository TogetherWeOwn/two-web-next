<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<AdminShell title="Event attendance">
  <section>
    <h1>Event attendance</h1>
    <p class="hint">Read-only preview with synthetic data.</p>
    <h2>{data.eventTitle}</h2>
    <p>
      Counting window<br />
      <time datetime={data.windowStart.iso ?? undefined}>{data.windowStart.label}</time>
      to <time datetime={data.windowEnd.iso ?? undefined}>{data.windowEnd.label}</time>
    </p>
    <p>{data.attendedCount} participants reached the {data.thresholdMinutes}-minute attendance threshold.</p>
    <table class="admin-table">
      <caption>Recorded participation</caption>
      <thead>
        <tr>
          <th scope="col">Participant</th>
          <th scope="col">Minutes</th>
          <th scope="col">Sessions</th>
        </tr>
      </thead>
      <tbody>
        {#each data.rows as row (row.participant)}
          <tr>
            <th scope="row">{row.participant}</th>
            <td>{row.minutes}</td>
            <td>{row.sessions}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </section>
</AdminShell>
