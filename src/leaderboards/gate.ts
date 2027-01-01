/**
 * The edge gate in front of the member leaderboard (edge/leaderboard-gate-worker.ts)
 * passes a response only when the app says, on that response, that every hide
 * was applied or that it names no member. Anything else becomes a 503. Set this
 * only where that is true, and change the value when another kind of hide is
 * added, so that versions without it stay withheld.
 */
export const HIDES_APPLIED = {
  "x-leaderboard-hides": "website+discord+analytics+support",
} as const;

export const GATE_HEADER = "x-leaderboard-gate";

/** The gate reads an unproven page whole, so it stops here. The page is about 115 kB. */
export const GATE_MAX_BODY_BYTES = 2 * 1024 * 1024;
