import postgres from "postgres";
import { requireGithubRunner, requireTestDatabase } from "./ci-only.mjs";

requireGithubRunner();
const sql = postgres(requireTestDatabase(process.env.DATABASE_URL), { max: 1 });
try {
  await sql`
    insert into events (event_key, title, description, starts_at, ends_at, timezone, status, capacity, rsvp_open)
    values ('01J00000000000000000000001', 'E2E Community Night', 'Disposable browser fixture',
      '2099-01-01T18:00:00Z', '2099-01-01T20:00:00Z', 'UTC', 'published', 10, true)
  `;
  await sql`
    insert into events (event_key, title, description, starts_at, ends_at, timezone, status, capacity, rsvp_open)
    values ('01J00000000000000000000002', 'E2E Past Night', 'Disposable past-archive fixture',
      '2020-01-01T18:00:00Z', '2020-01-01T20:00:00Z', 'UTC', 'published', 10, true)
  `;
  await sql`
    insert into events (event_key, title, description, starts_at, ends_at, timezone, status, capacity, rsvp_open)
    values ('01J00000000000000000000003', 'E2E Calendar May', 'Disposable calendar-month fixture',
      '2099-05-15T18:00:00Z', '2099-05-15T20:00:00Z', 'UTC', 'published', 10, true)
  `;
  await sql`
    insert into events (event_key, title, description, starts_at, ends_at, timezone, status, capacity, rsvp_open)
    values ('01J00000000000000000000004', 'E2E Calendar June', 'Disposable calendar-month fixture',
      '2099-06-15T18:00:00Z', '2099-06-15T20:00:00Z', 'UTC', 'published', 10, true)
  `;
} finally {
  await sql.end();
}
