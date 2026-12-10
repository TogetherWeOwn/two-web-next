<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";

// Markup contract of JoinAttemptsPage (src/admin/pages/join-attempts.tsx):
// the lookup field ids, the scroll region and result-list testids, the five
// scoped columns, the empty testid, the detail hrefs and the paging nav are
// shared, so the existing admin E2E selectors still apply when this route owns
// traffic. Dates arrive pre-rendered as ISO strings from the load, exactly
// as the Hono page emits them. Search stays an exact Discord/request-id
// match owned by the shared read — no substring scan, no new grammar here.
// (Wording here avoids bare Tailwind utility names: the v4 scanner lifts
// candidates from Svelte sources and would otherwise emit unused rules for
// any it finds into the client stylesheet.)
// No <script> island: the Hono viewer ships no JavaScript, so this page
// carries none either (csr=false comes from the admin group layout).
let { data }: PageProps = $props();
const query = $derived(data.query);
const outcomes = $derived(
  query.outcome !== "" && !data.outcomes.includes(query.outcome)
    ? [...data.outcomes, query.outcome]
    : data.outcomes,
);
</script>

<AdminShell restoredWrite={data.restoredWrite} title="Join attempts">
<section aria-labelledby="join-attempts-heading">
  <h1 id="join-attempts-heading">Join attempts</h1>
  <p class="hint">
    Read-only. Last {data.retentionDays} days, newest first. Search is an exact Discord id or request id.
  </p>
  <form method="get" action="/admin/join-attempts" class="filters">
    <div class="field">
      <label for="q">Discord id or request id</label>
      <input id="q" name="q" type="search" value={query.q} />
    </div>
    <div class="field">
      <label for="outcome">Outcome</label>
      <select id="outcome" name="outcome">
        {#each ["", ...outcomes] as o (o)}
          <option value={o} selected={o === query.outcome}>{o === "" ? "All" : o}</option>
        {/each}
      </select>
    </div>
    <div class="field">
      <button type="submit" class="btn">Filter</button>
    </div>
  </form>
  <p id="join-attempts-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex: the labelled scroll region stays keyboard-focusable exactly like the Hono viewer (axe scrollable-region-focusable requires a focusable scroller); role="region" names it, tabindex={0} reaches it. -->
  <div
    class="admin-table-scroll"
    role="region"
    aria-label="Join attempts list"
    aria-describedby="join-attempts-scroll-hint"
    tabindex={0}
    data-testid="join-attempts-table-scroll"
  >
    <table class="admin-table" data-testid="join-attempts-table">
      <thead>
        <tr>
          <th scope="col">Outcome</th>
          <th scope="col">Source</th>
          <th scope="col">Discord id</th>
          <th scope="col">Request id</th>
          <th scope="col">Attempted (UTC)</th>
        </tr>
      </thead>
      <tbody>
        {#each data.rows as r (r.id)}
          <tr>
            <td>
              <a
                href={`/admin/join-attempts/${r.id}`}
                aria-label={`View join attempt ${r.id}: ${r.outcome}`}>{r.outcome}</a
              >
            </td>
            <td>{r.source ?? ""}</td>
            <td>{r.discordId ?? ""}</td>
            <td>{r.requestId ?? ""}</td>
            <td>{r.createdAt}</td>
          </tr>
        {:else}
          <tr>
            <td colspan={5} data-testid="join-attempts-empty">No join attempts.</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <nav aria-label="Join attempt pages" class="actions">
    {#if data.prevUrl}
      <a rel="prev" href={data.prevUrl}>Previous</a>
    {/if}
    <span>Page {query.page}</span>
    {#if data.hasNext && data.nextUrl}
      <a rel="next" href={data.nextUrl}>Next</a>
    {/if}
  </nav>
</section>
</AdminShell>

<style>
  section {
    color: var(--color-lobby-ink);
    border-color: var(--color-hair2);
    padding-block: var(--space-6);
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  section :global {
    h1 {
      margin-block: 0 var(--space-3);
      font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
      letter-spacing: var(--tracking-h3);
    }

    .hint, #join-attempts-scroll-hint {
      margin-block: 0 var(--space-3);
      color: var(--color-lobby-muted);
      font-size: inherit;
    }

    .filters, .actions {
      flex-wrap: wrap;
      gap: var(--space-3);
    }

    .filters {
      margin-block-end: var(--space-4);
    }

    .filters .field {
      min-inline-size: 0;
    }

    .filters .field:first-child {
      flex: 1 1 14rem;
      max-inline-size: 20rem;
    }

    .field label {
      margin-block-end: var(--space-1);
      font-weight: var(--font-weight-semibold);
    }

    .field :is(input, select) {
      min-block-size: 44px;
      padding: var(--space-2) var(--space-3);
      color: var(--color-lobby-ink);
      background: var(--color-lobby-raised);
      border: 1px solid var(--color-lobby-line);
      border-radius: var(--radius-s);
    }

    .filters .btn {
      padding-inline: var(--space-4);
      color: var(--color-lobby-on-accent);
      background: var(--color-lobby-accent);
      border: 1px solid transparent;
      border-radius: var(--radius-s);
      font: inherit;
      font-weight: var(--font-weight-semibold);
      letter-spacing: normal;
      text-transform: none;
    }

    .filters .btn:hover {
      background: var(--color-accent-hi);
    }

    .admin-table-scroll {
      scrollbar-color: var(--color-lobby-line) var(--color-lobby-surface);
    }

    .admin-table {
      border-collapse: separate;
      border-spacing: 0;
    }

    .admin-table :is(th, td) {
      padding: var(--space-2) var(--space-3);
      border-color: var(--color-hair2);
    }

    .admin-table th {
      background: var(--color-lobby-raised);
      font-weight: var(--font-weight-regular);
      white-space: nowrap;
    }

    .admin-table :is(th, td:nth-child(n + 3)) {
      font-family: var(--font-data);
    }

    .admin-table td:nth-child(4) {
      min-inline-size: 16ch;
    }

    .admin-table td {
      overflow-wrap: anywhere;
    }

    .admin-table td:nth-child(2) {
      overflow-wrap: break-word;
    }

    .admin-table :is(td:first-child:not([colspan]), td:nth-child(3), td:nth-child(5)) {
      white-space: nowrap;
    }

    .admin-table :is(th:first-child, td:first-child:not([colspan])) {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
    }

    .admin-table td:first-child:not([colspan]) {
      background: var(--color-lobby-surface);
    }

    .admin-table td[colspan] {
      padding-block: var(--space-4);
      color: var(--color-lobby-muted);
    }

    .actions {
      margin-block-start: var(--space-6);
    }

    :is(.admin-table, .actions) a {
      display: inline-block;
      padding-block: var(--space-1);
      color: var(--color-lobby-accent);
      text-decoration: underline;
    }

    :is(input, select, button, a, .admin-table-scroll):focus-visible {
      outline: var(--focus-width) solid var(--color-lobby-focus);
      outline-offset: var(--focus-offset);
    }
  }

  @media (forced-colors: active) {
    section :global(:is(input, select, button, a, .admin-table-scroll):focus-visible) {
      outline-color: Highlight;
    }
  }
</style>
