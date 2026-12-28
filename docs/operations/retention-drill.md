# Saved edition retention drill

The PR preview deploys the web Worker against shared staging. The Jobs preview
omits the midnight prune. Neither qualifies saved edition cleanup. The
[manual drill](../../.github/workflows/retention-drill.yml) instead drives a
one-use hosted Worker built from reviewed main. Its [test entry](../../ci/retention/worker.mjs)
calls the candidate's actual Jobs `scheduled` export with `0 0 * * *` on demand.
It tests the handler and committed recovery. It does not test Cloudflare cron
delivery, hosted backups of live data or production recovery.

**Leave dispatch disarmed until Engineering provisions all resources within
existing allowances.** No fallback to a shared database, preview Worker or local
emulator. A successful drill does not authorize [activation](../jobs-handoff.md#before-flag-on).

## Disposable runner

Use a fresh private Linux runner with Node 24, locked root dependencies,
PostgreSQL and matching client tools on PATH. Only this runner can administer
its own disposable `agent-testdb` on `127.0.0.2:5432` as `agent_test`. Keep that
login local. Disable statement and parameter logging. Preload
`pg_stat_statements`, use UTC and require SCRAM for runtime connections.
Start from an empty cluster. The runner must have no application credentials,
database environment overrides, dotfiles with secrets or shared mounts.

In its `postgres` database apply [the disposable role setup](../../ci/disposable-runtime-role.sql),
create the `pg_stat_statements` extension and set the database default
`retention.drill` to the run identifier below. This marker belongs only on
the disposable cluster. Use `local` for a developer rehearsal.

### Local rehearsal

With the above cluster and dependencies ready, run
`node ci/retention/drill.mjs --local` outside Actions. It creates its own
database and login and runs the same entry in local workerd with a synthetic
version ID. This is rehearsal evidence even on a hosted machine.
To test failure cleanup locally, put a temporary executable named `pg_restore`
that exits nonzero first on PATH for this invocation only. Expect the
post-commit checks to pass, cleanup to finish and the command to fail.
Check for leftover run databases, logins and scratch files. Destroy the cluster.

## Hosted procedure for Engineering after review

1. Restrict the **retention-staging** environment to protected `main`, require
   independent approval and disallow self-approval. Restrict the dedicated
   runner group of the same name to this repository and this workflow on
   `main`. Use a one-job runner. Arrange independent expiry and destruction
   of all resources on timeout or cancellation. Keep Cloudflare administration
   credentials off the runner.
2. Verify the full reviewed merge SHA against current `origin/main`. Set the
   repository variable `RETENTION_DRILL_SHA` to that SHA. Dispatch **Saved
   edition retention drill** from `main` with that exact `candidate`. Leave
   the environment approval pending. Record `DRILL_RUN` as the decimal Actions
   run ID, a hyphen and the attempt number. Use a fresh attempt and resources
   on every retry.
3. Prepare the runner as above with `retention.drill` set to `DRILL_RUN`'s
   value. As its owner create a blank database from `template0` named
   `two_web_next_tog` followed by the run ID, a single zero and the attempt.
   Set that database's `retention.run` default to the same hyphenated run
   identifier. Reserve the database name with a trailing `9` for restore.
   Create `drill_<run ID>_<attempt>` as an expiring NOINHERIT login without
   administrative privileges. Grant it only membership in `two_web_app`,
   set its default role to `two_web_app` and restrict it to the blank database.
   Provision a new, uncached Hyperdrive through a private connection to that
   database with this login. Confirm its origin, role and database independently.
4. In a separate clean checkout at the reviewed SHA, fetch `origin/main`,
   install locked dependencies and use a dedicated isolated Workers account
   with a `retention-ci-<lowercase letters or digits>` workers.dev subdomain.
   Verify that `retention-<DRILL_RUN>` does not already exist. Supply
   `REVIEWED_SHA`, `DRILL_RUN` and the new binding ID as `RETENTION_HYPERDRIVE`.
   Generate a private config outside the checkout and deploy only that config
   under Engineering's authorization.

   ```sh
   umask 077
   scratch=$(mktemp -d)
   node ci/retention/config.mjs > "$scratch/worker.json" &&
     node_modules/.bin/wrangler deploy --config "$scratch/worker.json" --env=""
   ```

5. Through protected secret controls, set a fresh 32-byte random value encoded
   as lowercase hex as Worker secret `TOKEN` and environment secret
   `RETENTION_TOKEN`. Never pass it in arguments or log it. Verify the final
   deployed version after adding the secret, its candidate, expiry, and its
   single disposable DB binding. There must be no routes on application hosts,
   queues, triggers, tails, mailers or other bindings. Record the version UUID
   as environment variable `RETENTION_VERSION` and the account subdomain label
   as `RETENTION_SUBDOMAIN`. Approve only that attempt. The entry expires 30
   minutes after config generation. A missing resource, mismatched SHA or
   version, stale attempt or skipped job cannot qualify.

## Results and teardown

Keep only the run link, SHA, Worker version, role, phase results and deletion
confirmation. The read-only handshake must reach this runner's empty database
as `two_web_app` before migration or seeding. The drill checks the unset
switch, takes a private custom-format dump, commits the enabled prune, reads it
back over new connections and repeats it. An edition-only member loses just the
old edition. A fresh save, ignore, recent login, session and another owner's
identical offer survive. The recent login has only a sign-in date, as after a
failed roster refresh. A member without a sign-in date keeps every save. It
also checks wishlist and alert retention. An expired unconfirmed address stays,
because the switch does not cover it. With the switch false, newly eligible
records survive. A separate invocation fixes the Worker clock at leap day to
test the cutoff and both adjacent milliseconds. The archive digest must match
before restore to the empty second database. All rows and sequence positions
must match the pre-prune state. Last, it records the interruption with cleanup
off, as before a [rollback to an older
sign-in](../jobs-handoff.md#establish-the-account-retention-start). Overdue
members then keep their saves even with the switch on.

On success or failure the runner attempts to drop admitted databases and login
and remove the private archive. Turning retention off cannot undo a commit.
Use the fresh restore comparison as the recovery check. Never transfer the
dump to a shared service. On failure stop the run and withhold activation.

On **every** exit, including a rejected approval or runner loss, Engineering
must clear `RETENTION_DRILL_SHA`, remove the one-use Worker and its secret,
delete the dedicated Hyperdrive and private connection, destroy the ephemeral
runner, cluster and scratch directory, and remove the environment secret and
attempt variables. Verify absence against the recorded resource identifiers.
Expiry only disables the endpoint. If cleanup is incomplete, record the
failure privately and stop before another run.
