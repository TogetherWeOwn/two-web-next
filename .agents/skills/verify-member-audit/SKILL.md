---
name: verify-member-audit
description: Model-check overlapping Kit member reads. Use when changing memberReadResponse, subject capture, response buffering, audit deadlines, or the afterRelease hook.
---

# Check Kit member read isolation

When a request reads other members' data, Kit must finish all reads and record that request's access before releasing the response or calling `afterRelease`.
Sharing a pending audit could let one viewer receive member data with no record of that access.

Run at the repo root with [CI's Node 24.22.3](../../../.github/actions/setup-ci-deps/action.yml) and the root dependencies from `npm ci`. No database or credentials are needed.

```sh
node --import ./bin/ts-hook.mjs .agents/skills/verify-member-audit/check.ts
```

Require exit 0 and `PASS 1326 schedules, 486 with two pending audits`. The [checker](check.ts) runs the working tree's TypeScript to exercise the real async contexts, streams, and deadline race.

## What a pass covers

Two synthetic viewers start together with the member leaderboard declaration. Each render reads the viewer and a shared member. A second keyed read in the stream returns a different member for each request and repeats the shared member.

Each request has seven paths. The checker interleaves every pair in every allowed order and checks both requests after each event, up to eight events per schedule.

- If the stream closes (`end`) before the second read finishes (`rows`), expect refusal without a write, even after the rows arrive.
- If `rows` comes first, `end` must start one write for that viewer with both distinct subjects and no self entry. Subject order is immaterial. The response and hook must wait.
- Only `recorded` before `deadline` releases the 200 body and cookie and runs the hook once.
- A false result (`missing`), rejection (`reject`), or deadline must give a plain 503 without the rendered body, cookie, or hook. All three late write outcomes must leave the refusal intact.

Both 200 and 503 responses must carry `Cache-Control: private, no-store`.

Assume accurate owner keys and a sink whose `true` means a committed write. Node drains microtasks between events. The virtual clock advances 1 ms at each close and jumps to the oldest pending deadline. This excludes timer ties, other microtask orders, more requests, route dispatch, database behavior, and the Workers runtime.

## Check for drift

Compare against the last verified source commit, including uncommitted changes.

```sh
git diff cebbc09cd49c3d96b387795b5d1489a84b0978fc -- src/member-reads.ts src/access-log.ts src/route-ownership.ts src/admin/store-access.ts
```

- [member-reads.ts](../../../src/member-reads.ts) tracks reads in `keyedMemberRead`, `permittedRead`, `memberQueryPermit`, `declareMemberResult`, and `captureMemberKeys`. Trace release through `memberReadResponse`, `bufferedCopy`, `releaseAfterAudit`, and `refusedResponse`.
- [access-log.ts](../../../src/access-log.ts) supplies `withAccessAuditDeadline` and `MEMBER_ACCESS_AUDIT_TIMEOUT_MS`.
- Check the fixture assumptions against [renderMemberRead and ROUTE_MANIFEST](../../../src/route-ownership.ts) and [recordAccess](../../../src/admin/store-access.ts). The checker substitutes the renderer, query results, audit sink and release hook.

On `FAIL`, follow the printed events up to the first mismatch. For example, A finishes its reads and closes its stream. B does the same while A's write is pending. If B reuses A's promise, `B audit count` is zero. A's success would release both responses.

If the steps are possible, report the trace and harm. Keep the failing check. If a step is impossible, correct the fixture or `moves` against the source. Change the expectation only for a documented change to the promise. Recount schedules if the bounds change.

In a disposable worktree, temporarily remove the `!recorded` guard in `releaseAfterAudit`. Require failure on `missing`. Undo just that edit and rerun. Advance the sync commit only after confirming the check describes the new committed source. Use `/maintain-formal-verification-skill` after changes that missed this check.
