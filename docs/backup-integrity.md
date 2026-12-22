# Database backup byte-integrity contract

`bin/db-backup.sh` now verifies **stored archive bytes**, separately from its
manifest publication proof. A SHA-256 receipt is not a PostgreSQL restore test,
row comparison, authenticity signature, or proof of recoverability. It does not
protect against an actor replacing both archive and receipt consistently.

## Receipt and publication

An archive at `KEY.dump` has a sidecar at `KEY.dump.digest.json`:

```json
{"archiveKey":"neon/staging-staging-20261001T000000Z.dump","sha256":"<64 lowercase hex characters>","sizeBytes":12345,"version":1}
```

`bin/backup/integrity-helper` streams binary bytes through SHA-256 and records
nonzero byte length and exact object-key identity. Verification requires the
version-1 schema, identity, size and digest to match. Malformed/oversized receipts
and empty archives fail. Python 3 and the existing Wrangler CLI are sufficient;
no extra packages or credentials are needed.

For `backup`, the script:

1. Creates the receipt from the local, nonempty dump.
2. PUTs the archive, GETs **all archive bytes**, and verifies those bytes against
   the original local receipt. A successful HTTP/CLI GET alone is not success.
3. PUTs the receipt and GETs it back, requiring an exact match to the local
   receipt. It never derives the expected digest from downloaded bytes.
4. Publishes both object keys in the existing line-oriented `MANIFEST.txt`, then
   checks that both are present in the re-downloaded manifest. Only then does it
   print `backup: KEY` and exit zero.

Receipt keys are additional manifest lines, not additional daily/weekly backups.
Current archive names, branch prefixes, EU jurisdiction, upload flags and
newest-7-daily/newest-4-weekly defaults are unchanged. Failed verification does
not publish the new pair; an uploaded object may remain outside the manifest.
No automatic orphan cleanup or store backfill is introduced. Concurrent-writer
semantics are unchanged; this is not a transactional manifest redesign.

The manifest is admitted before any remote mutation (`bin/backup/manifest-helper`).
Only Wrangler's explicit missing-key diagnostic lets `backup` initialize a first
manifest; every other read failure (auth, transport, unclassified) refuses with
a nonzero exit and leaves the inventory and archives untouched. Each line must
be a valid daily or weekly archive key (or its `.digest.json` receipt) for the
selected branch prefix; malformed, duplicate or foreign-branch lines refuse the
whole inventory before an upload, promotion PUT or rotation DELETE.

## Optional snapshot receipt for a private restore comparison

`python3 bin/backup/snapshot_capture.py EXPECTED KEY NEW_DIRECTORY` uses `DATABASE_URL` and PG18 clients.
Freeze owner-only `EXPECTED` JSON with `source` (qualified opaque source ID), `host`, `port` (string),
`database`, `role`, `databaseOid` (integer), branch `archivePrefix`, full daily `archiveKey`, and `ranges`.
Use inclusive positive PK ranges of at most 128 positions for `events` and `rsvps`. Keep a separate owner-only 32-byte random `KEY`. Admission requires `verify-full` with system CAs outside the loopback fixture.

Both probes read the exported read-only repeatable-read snapshot imported by the dump. Limits are
2 s per statement, 250 ms per lock, 10 s for client reads, 1 MiB per probe and 300 s for the dump.
Nonempty projections cover event ID, instants, status, RSVP-open, capacity and sync revisions, and
RSVP ID, event/member, status, creation time, legacy ordering ID and mirror time. HMAC-SHA-256 frames
the plan, typed ordered fields and count, using decimal integers, UTC epoch microseconds and tagged NULL.

Success publishes `archive.dump`, `archive.digest.json` and private `baseline.json` under an owner-only parent.
The seal covers the plan, archive identity and digest, baseline and opaque snapshot reference with UTC observation time.
A fenced restore uses `load_plan` and `compare`. Publish only verdicts. Empty cohorts and infinite instants refuse.
Reconcile output and scratch after interruption. Before live use, qualify direct TLS, role and full
counts/read coverage, indexed plans, approval controls, private diagnostics, retention and disposition.
The [hosted rehearsal](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/hosted-restore-rehearsal.md) exercises the fenced executor on synthetic input.

## Check outcomes and legacy compatibility

```sh
./bin/db-backup.sh check staging
./bin/db-backup.sh check staging --require-verified
```

Both commands download full archives; budget local disk space and read traffic
accordingly. Every Wrangler call continues to use the configured jurisdiction.

| Output | Meaning | Default exit | `--require-verified` exit |
| --- | --- | --- | --- |
| `verified: KEY` | Nonempty bytes match receipt identity, size and SHA-256 | 0 if all checks pass | 0 if all checks pass |
| `corrupt: KEY` | Receipt invalid or stored bytes differ | nonzero | nonzero |
| `missing: KEY` | Archive GET failed (missing or transport/access failure) | nonzero | nonzero |
| `unverified: KEY (receipt unavailable)` | Receipt GET failed; **not byte-verified** | 0 only for legacy keys with no receipt line in the manifest | nonzero |

A receipt already listed in the manifest cannot silently downgrade to legacy
success: its GET failure makes **both** modes fail. An orphan receipt line without
its archive line also fails. Receipt GET failures are described as unavailable,
not definitively absent, because Wrangler's exit status alone does not distinguish
absence from a transport/access failure. In compatibility mode the final summary
explicitly counts legacy-unverified archives instead of claiming all are verified.
Use `--require-verified` when every listed archive must have byte-integrity proof.
No command in this change manufactures receipts for old stores.

## Promotion and retention

`promote-weekly` requires the source daily's receipt and verifies the downloaded
source **before** generating the weekly receipt. Missing/unavailable or invalid
source receipts fail; legacy archives are not blessed by hashing whatever bytes
happen to be retrieved. The weekly receipt names the weekly key, and the archive
and receipt pass the same read-back gate as a new backup before both keys are
added to the manifest.

`rotate` computes one deterministic retention plan from the existing
daily/weekly ordering and limits, then previews or applies that exact plan.
Supported policy bounds are `BACKUP_KEEP_DAILY` 1..365 and `BACKUP_KEEP_WEEKLY`
1..52 (defaults 7/4); other values are rejected before any storage call. For
each expired archive the plan deletes the archive and its manifest-listed
receipt; retained archives keep their receipt lines. Legacy entries without
receipt lines retain their previous lifecycle. Bare `rotate` and `--dry-run`
are identical nonmutating previews printing exact disjoint keep/delete archive
lines; only `--apply` deletes, and only the planned targets. `--json` emits a
byte-stable version-1 plan with mode, policy, keep/delete, actions and a safe
nextAction. Unlisted objects are out of scope, as before.

R2 does not provide an atomic archive/receipt/manifest transaction here. A paired
delete failure exits nonzero and leaves the old manifest unchanged; one object
may already have been deleted. Do not treat that partial rotation as success.
This preserves the existing failure model instead of silently discarding the
failed pair's manifest evidence or redesigning retention.

## Local-only verification

```sh
bash ci/backup-integrity-selftest
python3 ci/backup-target-selftest
bash ci/db-backup-argv-selftest.sh
python3 ci/backup-manifest-admission-selftest
python3 ci/backup-restore-proof/selftest.py
bash ci/db-backup-retention-plan-selftest.sh
bash ci/db-backup-selftest.sh
bash -n bin/db-backup.sh ci/backup-integrity-selftest
```

The dedicated integrity suite uses a binary synthetic file larger than one hash
chunk, fake `pg_dump`, a fixed clock, and fake R2 on local disk. It tests successful
PUTs whose GETs return truncated or same-length altered bytes, malformed/missing
receipts, strict legacy behavior, source/destination promotion verification,
receipt transport failures, exact pairing and retention failures.

## Required CI

The `check` job in `.github/workflows/ci.yml` runs all seven suites above, each as
its own step, so a red one fails the `check` job and therefore the required
`ci-ok`. No
step is `continue-on-error`. The six gated suites run when the change scope
selects `app` or `full` (any path under `bin/` or `ci/`, including
`bin/db-backup.sh`, `bin/backup/**`, `ci/backup-*` and
`ci/db-backup-*.sh`), and on every push to `main`, scheduled run and
dispatch. Docs-only and draft runs skip them like every other heavy step.
`test/change-scope.test.ts` fails if a step is removed, loses its gate, swallows
its exit code, or if a backup input stops selecting the `app` scope.

Every suite uses synthetic dumps and fake clients and storage on local disk. They
need no secrets, network, R2 or database. A green run proves the fixture behavior
only; it does **not** prove that a live backup exists or can be restored. The
suites need `pg_dump` stubs to survive nested Bash: do not run them under a shell
startup file (`BASH_ENV`) that resets `PATH`, or they stop with
`db-backup: pg_dump not found`.

API references:
- [Python SHA-256 streaming update](https://docs.python.org/3/library/hashlib.html#hashlib.hash.update)
- [Wrangler R2 object get/put/delete flags](https://developers.cloudflare.com/workers/wrangler/commands/r2/)
