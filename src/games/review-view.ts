// GameReviews.svelte imports this, so this file must not import server code.
export const MIN_REVIEWS_FOR_SCORE = 3;
export const REVIEW_REPORT_REASONS = ["spam", "abuse", "spoiler", "other"] as const;
export type ReviewReportReason = (typeof REVIEW_REPORT_REASONS)[number];
export type ReviewStatus = "pending" | "visible" | "hidden";

const OUTCOMES: Record<string, string> = {
  saved: "Review saved. It appears here once a moderator approves it.",
  deleted: "Your review is deleted.",
  reported: "Thanks. A moderator will look at your report.",
  "400":
    "Choose a rating from 1 to 5, keep the review under 2,000 characters, and tick the consent box.",
  "401": "Sign in again to change reviews.",
  "403": "Only server members can review games.",
  "404": "That game or review is not available any more.",
  "429": "Too many changes. Try again in a minute.",
};

export function reviewNotice(outcome: string | null): string | null {
  if (outcome === null) return null;
  return Object.hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome]! : "Something went wrong. Try again.";
}

export function scoreSummary(score: { average: number; count: number } | null): string {
  if (!score) return `A score shows once ${MIN_REVIEWS_FOR_SCORE} member reviews are published.`;
  return `${score.average.toFixed(1)} out of 5 from ${score.count} member ${score.count === 1 ? "review" : "reviews"}`;
}

export const OWN_STATUS: Record<ReviewStatus, string> = {
  pending: "Waiting for a moderator. It is not public yet.",
  visible: "Published.",
  hidden: "Hidden by a moderator. It is not public.",
};

export const stars = (rating: number) => "★".repeat(rating) + "☆".repeat(5 - rating);
