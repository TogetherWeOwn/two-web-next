export const LOCAL_FIXTURE_TITLE_PREFIXES = Object.freeze([
  "E2E Waitlist ",
  "E2E Promotion ",
  "E2E Pause ",
  "E2E Moderator ",
  "E2E Filter ",
]);
export const LOCAL_SWEEP_STATUSES = Object.freeze(["published", "draft"]);

export function isLocalFixtureTitle(title) {
  return LOCAL_FIXTURE_TITLE_PREFIXES.some((prefix) => title.startsWith(prefix));
}

export async function sweepLocalFixturesDb(sql) {
  const rows = await sql`
    UPDATE events SET status = 'cancelled', updated_at = now()
    WHERE status IN ('draft', 'published')
      AND (
        title LIKE 'E2E Waitlist %'
        OR title LIKE 'E2E Promotion %'
        OR title LIKE 'E2E Pause %'
        OR title LIKE 'E2E Moderator %'
        OR title LIKE 'E2E Filter %'
      )
    RETURNING event_key
  `;
  return rows.map((row) => row.event_key);
}
