export const rsvpPauseReviewCopy = {
  summary: "Review pause",
  target: "Saved event",
  consequence:
    "Pausing closes signups and freezes the waitlist line. Reopening settles waitlist vacancies.",
  keep: "To keep RSVPs open, close this review using Review pause again. Opening or closing this review changes nothing.",
  final: "Pause RSVPs",
} as const;

/** Escape exactly like Svelte 5 escape_html: text escapes & and <; attribute
 * values additionally escape ". Neither escapes > or '. */
function escapeReviewText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

function escapeReviewAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function renderRsvpPauseReviewHtml(
  title: string,
  eventKey: string,
  titleSuffix = "",
): string {
  const copy = rsvpPauseReviewCopy;
  const safeTitle = escapeReviewText(title);
  const safeLabel = escapeReviewAttr(`${copy.summary}: ${title}${titleSuffix}`);
  const safePauseLabel = escapeReviewAttr(`Pause RSVPs for ${title}${titleSuffix}`);
  const safeKey = escapeReviewAttr(eventKey);
  return (
    `<details class="rsvp-review" data-testid="rsvp-pause-review">` +
    `<summary aria-label="${safeLabel}">${escapeReviewText(copy.summary)}</summary>` +
    `<p>${escapeReviewText(copy.target)}: <strong>${safeTitle}</strong></p>` +
    `<p class="rsvp-review-id">ID: ${escapeReviewText(eventKey)}</p>` +
    `<p>${escapeReviewText(copy.consequence)}</p>` +
    `<p>${escapeReviewText(copy.keep)}</p>` +
    `<form method="post" action="/admin/events/${safeKey}/rsvp-pause">` +
    `<button type="submit" class="btn" data-testid="rsvp-pause" aria-label="${safePauseLabel}">${escapeReviewText(copy.final)}</button>` +
    `</form></details>`
  );
}
