<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const view = $derived(data.view);
</script>

<AdminShell restoredWrite={data.restoredWrite} title={`Join attempt ${view.id}`}>
  <section aria-labelledby="join-attempt-heading">
    <p class="admin-back">
      <a href="/admin/join-attempts">Back to join attempts</a>
    </p>
    <h1 id="join-attempt-heading">Join attempt {view.id}</h1>
    <p class="hint">Read-only. Attempted at and trace identifiers are shown as recorded.</p>
    <h2>Outcome</h2>
    <dl class="record">
      <dt>Outcome</dt>
      <dd>{view.outcome}</dd>
      <dt>Source</dt>
      <dd>{view.source ?? "—"}</dd>
      <dt>Attempted at (UTC)</dt>
      <dd>
        <time datetime={view.createdAt}>{view.createdAt}</time>
      </dd>
    </dl>
    <h2>Trace</h2>
    <dl class="record">
      <dt>Request ID</dt>
      <dd>{view.requestId ?? "—"}</dd>
      <dt>Discord ID</dt>
      <dd>{view.discordId ?? "—"}</dd>
    </dl>
  </section>
</AdminShell>
