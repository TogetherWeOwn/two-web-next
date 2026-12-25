<script lang="ts">
import type { SavedEventReview } from "../../../src/admin/event-saved-review";

let { review, part }: { review: SavedEventReview; part: "banner" | "actions" | "rsvp" } = $props();
const needsCorrections = $derived(review.corrections.length > 0);
const blocked = $derived(needsCorrections || !review.updatedAt);
</script>

{#if part === "rsvp"}
  <section aria-label="Preview RSVP">
    <button type="button" class="btn" disabled aria-describedby="preview-rsvp-hint">RSVP</button>
    <p id="preview-rsvp-hint">RSVP is disabled in preview.</p>
  </section>
{:else if part === "actions"}
  <div class="review-actions" data-testid="event-review-actions">
    <div class="actions">
      {#if review.isDraft}
        <form method="post" action={review.publishHref}>
          <input type="hidden" name="review" value="1" />
          <input type="hidden" name="reviewed_updated_at" value={review.updatedAt ?? ""} />
          <button
            class="btn"
            type="submit"
            aria-label="Publish {review.title}"
            disabled={blocked}
            data-testid="publish-reviewed-event">Publish</button>
        </form>
      {/if}
      <a class="btn" href={review.editHref}>Back to edit</a>
    </div>
    {#if review.isDraft}
      <p class="hint">
        {blocked
          ? "Fix the problems above, save, then review again."
          : "Publishing uses the saved record you are reviewing. The server checks the current saved record again when you publish."}
      </p>
    {/if}
  </div>
{:else}
  <section
    class="notice"
    aria-label="Preview — moderator only"
    role={needsCorrections || review.error ? "alert" : "status"}
    data-testid="event-review"
  >
    {#if review.error}
      <!-- svelte-ignore a11y_autofocus -->
      <p tabindex="-1" autofocus data-testid="event-review-error"><strong>{review.error}</strong></p>
    {/if}
    <p><strong>{needsCorrections ? "Fix these before publishing" : "Preview — as members will see it"}</strong></p>
    <p>
      {review.guidance}
      {#if review.isDraft && !needsCorrections}
        Check it over, then publish from the bottom of this page when you&apos;re ready.
      {/if}
    </p>
    {#if review.unsaved}
      <p data-testid="event-review-unsaved">
        You have unsaved edits in the editor. This preview and Publish use only the last saved
        record. Save first, then review again.
      </p>
    {/if}
    <p>
      {#if review.updatedAt}
        Saved record last updated: <time datetime={review.updatedAt}>{review.updatedAt}</time> (UTC).
      {:else}
        Saved record update time is unavailable.
      {/if}
    </p>
    {#if needsCorrections}
      <ul>
        {#each review.corrections as issue}
          <li>{issue.message} <a href={issue.href}>{issue.label}</a></li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}
