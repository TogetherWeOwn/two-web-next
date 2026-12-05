# Mailflare sign-in analytics

This overlay targets [Mailflare `dd5df0d`](https://github.com/hieunc229/mailflare/tree/dd5df0d148b90f8a46995ca5d8ef98a3a49c04b1).
Run `bash integrations/mailflare/apply.sh /path/to/mailflare` against a clean
checkout of that commit, then apply the serving Worker's deployment settings.
The deployment overlay declares `MAILFLARE_RUM_ENABLED="false"` and the hook
also requires a valid `MAILFLARE_RUM_SITE_TOKEN`. Use the locked upstream
install and build and verify that `dist/server/wrangler.json` contains the
intended runtime flag before upload.

The login renderer supplies the HTML marker after its setup and session checks.
The Worker admits only a canonical HTTPS `GET /login` document navigation
with a safe referrer and no auth headers, auth cookies, or GPC. The browser
also checks the full URL, document referrer, GPC and the local session store
before loading the vendor script. A storage failure suppresses collection.
The eligible response is private and no-store. Only that candidate receives
the Cloudflare script and collector CSP sources. The script uses `spa: false`
and ordinary navigation into sign-in, successful sign-in, session redirects
and the password-reset link use full documents.

## Isolated acceptance

Use the `mailflare-rum-build` artifact for the exact PR head. Deploy it under
`ts-two-web-next-<key>-mailflare.<account-subdomain>.workers.dev`, set
`APP_URL` to that exact HTTPS origin, and use only a disposable D1 database
and synthetic mailbox. Keep the staging artifact's test Turnstile key paired
with Cloudflare's all-pass test secret. Remove the production routes, queues,
cron and external service bindings from the isolated config. Use a disposable
manual Web Analytics site for the test hostname.

Run `node integrations/mailflare/smoke.mjs uninitialized` with the flag on
and the empty database. Initialize only the disposable database with the
pinned migrations and a synthetic account. Set `MAILFLARE_SMOKE_ORIGIN`,
`MAILFLARE_SMOKE_EMAIL` (an `example.invalid` address) and
`MAILFLARE_SMOKE_PASSWORD` in the smoke process. Run `smoke.mjs off` and
`smoke.mjs on` with the matching runtime flag, using the same build. The
smoke records pass/fail without printing credentials or analytics payloads.
Delete the Worker, Web Analytics site and fixture database after acceptance and
confirm they are gone.

## Protected activation and rollback

Before activation, verify the published privacy policy covers webmail sign-in
analytics. Qualify the exact candidate through the protected release gate and
keep automatic Web Analytics injection and Zaraz off for the webmail host.
Capture the active Mailflare Worker version for rollback. Build with the
existing production Turnstile site key. Preserve the deployment overlay
including the live D1 binding, `keep_vars`, the sole `*/5 * * * *` cron,
the inbound retry/DLQ settings, and disabled `workers.dev` and preview URLs.
Verify bindings, queues and domains by readback.

During the protected rollout, set `MAILFLARE_RUM_ENABLED="true"` and bind
`MAILFLARE_RUM_SITE_TOKEN` to the manual Web Analytics site for
`webmail.two.gg`. Confirm one script and a successful collector POST from
canonical signed-out sign-in, and absence with GPC and after signing in.
Watch sign-in and Worker health through the first scheduled run and at least
30 minutes.

To roll back through the protected deployment path, redeploy with
`MAILFLARE_RUM_ENABLED="false"` or restore the captured pre-activation version
at 100%. Confirm fresh sign-in navigation and GPC responses are beacon-free,
verify sign-in still works, and update any operations version pins.
