<script lang="ts">
import { rsvpPauseReviewCopy as copy } from "../../../src/admin/rsvp-review";

let {
  title,
  eventKey,
  titleSuffix = "",
}: { title: string; eventKey: string; titleSuffix?: string } = $props();
</script>

<details class="rsvp-review" data-testid="rsvp-pause-review">
  <summary aria-label={`${copy.summary}: ${title}${titleSuffix}`}>{copy.summary}</summary>
  <p>{copy.target}: <strong>{title}</strong></p>
  <p class="rsvp-review-id">ID: {eventKey}</p>
  <p>{copy.consequence}</p>
  <p>{copy.keep}</p>
  <form method="post" action={`/admin/events/${eventKey}/rsvp-pause`}>
    <button
      type="submit"
      class="btn"
      data-testid="rsvp-pause"
      aria-label={`Pause RSVPs for ${title}${titleSuffix}`}>{copy.final}</button
    >
  </form>
</details>
