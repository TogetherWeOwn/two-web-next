<script lang="ts">
import { page } from "$app/state";
import AdminShell, { adminReadRetryHref } from "#lib/AdminShell.svelte";

// Admin group error boundary for GET /admin, /admin/events[/:key],
// /admin/featured[/:id] and /admin/activity-log: those loads throw the branded
// 404 (missing row) and 503 (database down) with private, no-store, so they
// render here inside the moderator chrome instead of the public root
// boundary — the join-attempts pattern generalized to the whole admin group.
// (Join-attempts keeps its own more-specific boundary.) The failure itself is
// never echoed — message and trace stay in the logs, never in a moderator's
// browser — and the page reads no session and no database merely to offer
// recovery. Back links are plain anchors, exactly like the Hono pages;
// csr=false comes from the admin group layout, so no client script ships.
// Guard refusals never reach this boundary: SvelteKit renders a layout
// failure above the layout, so the root boundary keeps serving those
// unchanged. noindex travels via AdminShell. The root layout forwards the
// dispatch's validated request id as page.data.requestId, rendered below in
// the support-reference block when present.
const routeId = $derived(page.route.id ?? "");
const eventFamily = $derived(routeId.startsWith("/admin/events/"));
const featuredFamily = $derived(routeId.startsWith("/admin/featured/"));
const reconciliationDetail = $derived(routeId === "/admin/reconciliation/[key]");
const missing = $derived(page.status === 404);
const outage = $derived(page.status === 503);
const resolutionError = $derived(
  reconciliationDetail && (page.status === 400 || page.status === 409),
);
const retryHref = $derived(
  outage || page.status === 500 || resolutionError ? adminReadRetryHref(page.url, "admin") : null,
);
const eventMissing = $derived(missing && eventFamily);
const featuredMissing = $derived(missing && featuredFamily);
const reconciliationMissing = $derived(missing && reconciliationDetail);
const reference = $derived(page.data?.requestId);
const title = $derived(
  eventMissing
    ? "Event not found"
    : featuredMissing
      ? "Featured content not found"
      : reconciliationMissing
        ? "Reconciliation record not found"
        : outage
          ? "Admin temporarily unavailable"
          : "Something went wrong",
);
</script>

<AdminShell {title}>
  <section aria-labelledby="admin-error-heading">
    <h1 id="admin-error-heading">{resolutionError ? "Resolution not recorded" : title}</h1>
    <p>
      {#if eventMissing}
        There is no event with that key. It may have been deleted.
      {:else if featuredMissing}
        There is no featured item with that id. It may have been deleted.
      {:else if reconciliationMissing}
        The key does not match a recorded reconciliation intent.
      {:else if resolutionError && page.status === 409}
        The record may already be resolved or no longer exist. Review it before trying again.
      {:else if resolutionError}
        Choose one of the listed resolutions and try again.
      {:else if outage}
        The admin panel is temporarily unavailable. Try again shortly.
      {:else}
        The request could not be completed. Try again shortly.
      {/if}
    </p>
    <nav aria-label="Error recovery">
      {#if retryHref}
        <a href={retryHref}>{resolutionError ? "Review the record" : "Retry loading"}</a>
      {/if}
      {#if eventFamily}
        <a href="/admin/events">Back to events</a>
      {:else if featuredFamily}
        <a href="/admin/featured">Back to featured</a>
      {:else if reconciliationDetail}
        <a href="/admin/reconciliation">Back to reconciliation</a>
      {/if}
      <a href="/admin">Back to the dashboard</a>
    </nav>
    {#if reference}
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{reference}</code>
      </p>
    {/if}
  </section>
</AdminShell>

<style>
  section {
    max-inline-size: 40rem;
    padding: clamp(1rem, 3vw, 1.5rem);
    border: 1px solid var(--color-lobby-line);
    border-radius: var(--radius-m);
    background: var(--color-lobby-raised);
    color: var(--color-lobby-ink);
  }

  h1 {
    margin: 0;
    font-size: var(--text-h3);
    line-height: var(--leading-heading);
  }

  p {
    color: var(--color-lobby-muted);
  }

  nav {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2) var(--space-5);
  }

  a {
    padding-block: var(--space-1);
    color: var(--color-lobby-accent);
    text-decoration: underline;
    text-underline-offset: 0.2em;
  }

  a:first-child {
    font-weight: var(--font-weight-semibold);
  }

  a:focus-visible {
    outline: var(--focus-width) solid var(--color-lobby-focus);
    outline-offset: var(--focus-offset);
  }

  .support-reference {
    margin-block-end: 0;
  }

  code {
    display: block;
    inline-size: fit-content;
    color: var(--color-lobby-ink);
    overflow-wrap: anywhere;
    user-select: all;
  }
</style>
