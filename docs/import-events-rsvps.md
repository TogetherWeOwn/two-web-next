# Legacy events and RSVPs import

The legacy import and verifier are retired. The tools and historical recipes
are archived at [6f0273f9d66ca5ffcc4fa826e5deaa93d78aa6c6](https://github.com/TogetherWeOwn/two-web-next/commit/6f0273f9d66ca5ffcc4fa826e5deaa93d78aa6c6).

## RSVP ordering compatibility

Migration `1010_rsvp-legacy-order` added nullable bigint `rsvps.legacy_id`.
Native answers leave it null. Waitlist ranking, row locks and automatic
promotion use `ORDER BY created_at, COALESCE(legacy_id, id), id` to preserve
equal-time ordering for existing legacy rows. Mixed native and legacy ties
are deterministic.

## Calendar wire range and exhaustion

Storage retains exact bigint revisions. RFC 5545 §§3.3.8 and 3.8.7.4
limit the `SEQUENCE` wire value to **0–2147483647**. The single-event ICS
export rejects an out-of-range revision and returns **503**, with no ETag or
cacheable calendar. The `/events.ics` collection instead skips the poison row
and serves the remaining events as **200**: the feed is METHOD:PUBLISH
full-state replace, so subscribers drop the skipped event from their calendars
while `/e/:key` still shows it as live. Every skip logs the exact count plus
the skipped event keys at warn level, so the stranded event can be found and
the identity migration below started. There is no clamping, modulo, reset, or
automatic UID change: any of those could make subscribers retain stale content
or create duplicate events.

At 2147483647 the last valid revision remains exportable; the next real edit
continues the database counter and suspends that event's ICS export
(skipped from the collection, 503 on the single-event download). Native edits
continue to work and preserve the stored revision. Previously imported
oversized counters follow the same export policy. Recovery requires an explicitly
approved calendar-identity migration (new UID and subscriber transition), not
lowering the counter on the existing UID. No such migration or cutover is
authorized by this document. Epoch-based compatibility also reaches this limit
in January 2038; plan the identity transition before that boundary.

The database trigger `events_ics_sequence` owns the revision for ordinary
application inserts and updates.
