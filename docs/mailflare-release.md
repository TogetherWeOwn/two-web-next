# Mailflare version promotion

Dispatch [mailflare-release](../.github/workflows/mailflare-release.yml) on protected
`main` with `operation=rehearse`. Record the archive SHA-256, main CI, rehearsal,
browser sign-in evidence, and current Worker UUID under the
[production release gate](../CONTRIBUTING.md#production-release-gate).

After approval, set `MAILFLARE_ACCEPTED_SHA256` in the protected `production`
environment and dispatch `promote` with the rehearsal run ID and current UUID.
Record both UUIDs and update the operations pins. Watch both domains and sign-in
for 30 minutes and through the first successful five-minute cron. Clear the digest
after the watch. For a regression, dispatch `rollback` with the serving UUID and
previous 100% UUID, then verify the restored version and update the pins.
