// Member-stats tuning constants, kept free of server imports on purpose: the
// Kit profile twin value-imports the milestones cap, and reaching it through
// stats.ts couples component code to the drizzle/member-read module graph.
// stats.ts re-exports both constants so existing server and test imports keep
// working unchanged.
export const MEMBER_STATS_BUDGET_MS = 500;
export const MEMBER_MILESTONES_CAP = 100;
