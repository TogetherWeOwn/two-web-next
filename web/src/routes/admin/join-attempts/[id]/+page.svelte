<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";

// Markup contract of JoinAttemptPage (src/admin/pages/join-attempts.tsx):
// the back link, the Outcome/Trace headings and definition terms, the UTC
// <time datetime> instant, and the em-dash fallbacks for missing trace
// fields are shared, so the existing admin E2E selectors still apply when
// this route owns traffic. Values arrive from the load in the exact Hono
// shape with the instant pre-rendered as an ISO string, exactly as the Hono
// page emits it. Svelte escapes every value on render, like the Hono JSX
// shell, so adversarial trace identifiers render as text, never markup.
// (Wording here avoids bare Tailwind utility names: the v4 scanner lifts
// candidates from Svelte sources and would otherwise emit unused rules for
// any it finds into the client stylesheet.)
// No <script> island: the Hono detail page ships no JavaScript, so this page
// carries none either (csr=false comes from the admin group layout).
let { data }: PageProps = $props();
const view = $derived(data.view);
</script>

<AdminShell restoredWrite={data.restoredWrite} title={`Join attempt ${view.id}`}>
  <section class="attempt-detail" aria-labelledby="join-attempt-heading">
    <p class="attempt-return">
      <a href="/admin/join-attempts">Back to join attempts</a>
    </p>
    <h1 id="join-attempt-heading">Join attempt {view.id}</h1>
    <p class="hint">Read-only. Attempted at and trace identifiers are shown as recorded.</p>
    <h2>Outcome</h2>
    <dl>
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
    <dl class="attempt-trace">
      <dt>Request ID</dt>
      <dd>{view.requestId ?? "—"}</dd>
      <dt>Discord ID</dt>
      <dd>{view.discordId ?? "—"}</dd>
    </dl>
  </section>
</AdminShell>

<style>
  .attempt-detail {
    border-color: var(--color-hair2);
    padding-block: var(--space-6);
    color: var(--color-lobby-ink);
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  .attempt-return {
    margin: 0 0 var(--space-4);
  }

  .attempt-return a {
    display: inline-flex;
    align-items: center;
    min-block-size: var(--space-6);
    border-radius: var(--radius-s);
    color: var(--color-lobby-accent);
    text-decoration: underline;
  }

  .attempt-return a:hover {
    color: var(--color-accent-hi);
  }

  .attempt-return a:focus-visible {
    outline: var(--focus-width) solid var(--color-lobby-focus);
    outline-offset: var(--focus-offset);
  }

  h1 {
    margin: 0 0 var(--space-2);
    font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
    letter-spacing: var(--tracking-h3);
    overflow-wrap: anywhere;
  }

  .hint {
    margin: 0;
    font-size: inherit;
  }

  h2 {
    margin: var(--space-5) 0 var(--space-2);
    font-size: var(--text-body);
    font-weight: var(--font-weight-semibold);
    line-height: var(--leading-title);
  }

  dl {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    margin: 0;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--color-hair2);
    border-radius: var(--radius-m);
    background: var(--color-lobby-raised);
  }

  dl :global(dt) {
    color: var(--color-lobby-muted);
  }

  dl :global(dd) {
    margin: 0;
    overflow-wrap: anywhere;
  }

  dl :global(time),
  .attempt-trace :global(dd) {
    font-family: var(--font-data);
  }

  @media (width < 40rem) {
    dl :global(dt:not(:first-child)) {
      margin-block-start: var(--space-2);
    }
  }

  @media (width >= 40rem) {
    dl {
      grid-template-columns: 11em minmax(0, 1fr);
      gap: var(--space-2) var(--space-4);
    }
  }
</style>
