<script lang="ts">
import type { EventEditorView } from "../../../src/admin/kit-event-edit";
import AdminRsvpPauseReview from "./AdminRsvpPauseReview.svelte";

let { view }: { view: EventEditorView } = $props();
</script>

<section class="editor-status" aria-label="Status">
  <h2>Status: {view.status}</h2>
  <div class="actions rsvp-actions editor-actions">
    {#if view.showPublish}
      <a class="btn editor-action" href={`/e/${encodeURIComponent(view.key)}?review=1`} data-testid="review-event">Review before publishing</a>
      <form method="post" action={`/admin/events/${view.key}/publish`}>
        <input type="hidden" name="saved_updated_at" value={view.updatedAt ?? ""} />
        <button type="submit" class="btn editor-action primary" data-testid="publish-event">Publish</button>
      </form>
    {/if}
    {#if view.showCancel}
      <form method="post" action={`/admin/events/${view.key}/cancel`}>
        <button
          type="submit"
          class="link editor-action danger"
          data-testid="cancel-event"
          aria-label={`Cancel event ${view.title}`}>Cancel event</button
        >
      </form>
    {/if}
    {#if view.status === "draft" || view.status === "published" || view.status === "cancelled"}
      <form method="post" action={`/admin/events/${view.key}/duplicate`}>
        <button type="submit" class="link editor-action quiet" data-testid="duplicate-event">Duplicate as draft</button>
      </form>
    {/if}
    {#if view.rsvpAction === "rsvp-pause"}
      <AdminRsvpPauseReview title={view.title} eventKey={view.key} />
    {:else if view.rsvpAction === "rsvp-reopen"}
      <form method="post" action={`/admin/events/${view.key}/rsvp-reopen`}>
        <button
          type="submit"
          class="link editor-action"
          data-testid="rsvp-reopen"
          aria-label={`Reopen RSVPs for ${view.title}`}>Reopen RSVPs</button
        >
      </form>
    {/if}
  </div>
</section>
