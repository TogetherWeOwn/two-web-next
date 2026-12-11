<script lang="ts">
import { OWN_STATUS, scoreSummary, stars } from "../../../src/games/review-view";
import { REVIEW_REPORT_REASONS, type ReviewStatus } from "../../../src/games/reviews";

type Review = { id: string; rating: number; body: string | null; createdAt: Date | string };
type Own = { id: string; rating: number; body: string | null; status: ReviewStatus };
let {
  slug,
  notice,
  reviews,
}: {
  slug: string;
  notice: string | null;
  reviews: {
    score: { average: number; count: number } | null;
    reviews: Review[];
    writer: boolean;
    own: Own | null;
  };
} = $props();
const action = $derived(`/game-reviews/${slug}/form`);
const day = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const reasons = { spam: "Spam", abuse: "Abuse or harassment", spoiler: "Spoilers", other: "Other" };
</script>

<section id={notice ? undefined : "reviews"} class="game-reviews" aria-labelledby="game-reviews">
  <h2 id="game-reviews">Member reviews</h2>
  {#if notice}<p role="status" class="review-notice" id="reviews" tabindex="-1">{notice}</p>{/if}
  <p class="score">{scoreSummary(reviews.score)}</p>

  {#if reviews.writer}
    <form method="post" {action} class="review-form">
      <input type="hidden" name="action" value="save" />
      <fieldset>
        <legend>{reviews.own ? "Your review" : "Rate this game"}</legend>
        {#if reviews.own}<p class="muted">{OWN_STATUS[reviews.own.status]}</p>{/if}
        <div class="rating">
          {#each [1, 2, 3, 4, 5] as value}
            <label><input type="radio" name="rating" {value} required checked={reviews.own?.rating === value} /> {value}</label>
          {/each}
        </div>
        <label for="review-body">Short review (optional)</label>
        <textarea id="review-body" name="body" rows="4" maxlength="2000" aria-describedby="review-body-help">{reviews.own?.body ?? ""}</textarea>
        <p id="review-body-help" class="muted">Up to 2,000 characters. Reviews are published without your name after a moderator approves them.</p>
        <label class="review-consent"><input type="checkbox" name="consent" value="yes" required /> I agree to publish this rating and review on this game page and at the game's public review address (/game-reviews/{slug}).</label>
        <button type="submit">{reviews.own ? "Update review" : "Publish review"}</button>
      </fieldset>
    </form>
    {#if reviews.own}
      <details class="review-delete">
        <summary>Delete my review</summary>
        <form method="post" {action}>
          <input type="hidden" name="action" value="delete" />
          <p class="muted">This permanently removes your rating and review.</p>
          <button type="submit">Delete permanently</button>
        </form>
      </details>
    {/if}
  {:else}
    <p class="muted">Sign in as a server member to rate this game.</p>
  {/if}

  {#if reviews.reviews.length}
    <ul class="review-list" role="list">
      {#each reviews.reviews as review (review.id)}
        <li>
          <p><span role="img" aria-label={`${review.rating} out of 5`}>{stars(review.rating)}</span> · <time datetime={new Date(review.createdAt).toISOString()}>{day.format(new Date(review.createdAt))}</time></p>
          {#if review.body}<p class="wrap-anywhere review-body">{review.body}</p>{/if}
          {#if reviews.writer && review.id !== reviews.own?.id}
            <details>
              <summary>Report</summary>
              <form method="post" {action}>
                <input type="hidden" name="action" value="report" />
                <input type="hidden" name="review" value={review.id} />
                <label for={`reason-${review.id}`}>Reason</label>
                <select id={`reason-${review.id}`} name="reason" required>
                  <option value="">Choose a reason</option>
                  {#each REVIEW_REPORT_REASONS as reason}<option value={reason}>{reasons[reason]}</option>{/each}
                </select>
                <button type="submit">Send report</button>
              </form>
            </details>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="muted">No published member reviews yet.</p>
  {/if}
</section>

<style>
  .game-reviews, .review-form fieldset {
    display: grid;
    gap: 0.75rem;
  }

  /* The site sheet paints fieldsets light; keep the dark surface and its ink. */
  .review-form fieldset {
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.5rem;
    background: var(--color-lobby-raised);
    color: var(--color-lobby-ink);
  }

  .rating {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .rating label {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-block-size: 44px;
    min-inline-size: 44px;
    cursor: pointer;
  }

  .review-consent {
    overflow-wrap: anywhere;
  }

  button, select {
    min-block-size: 44px;
    padding-inline: 0.75rem;
    font: inherit;
  }

  summary {
    box-sizing: border-box;
    min-block-size: 44px;
    padding-block: 0.5rem;
    cursor: pointer;
  }

  details form {
    display: grid;
    justify-items: start;
    gap: 0.5rem;
    padding-block: 0.5rem;
  }

  input[type="radio"], input[type="checkbox"] {
    accent-color: var(--color-lobby-accent);
  }

  .review-list {
    list-style: none;
    padding: 0;
    display: grid;
    gap: 1rem;
  }

  .review-list p, .score {
    margin: 0;
  }

  .review-body {
    white-space: pre-line;
  }

  .review-notice {
    margin: 0;
    padding: 0.5rem 0.75rem;
    border-inline-start: 4px solid var(--color-lobby-accent);
  }

  .muted {
    color: var(--color-lobby-muted);
  }
</style>
