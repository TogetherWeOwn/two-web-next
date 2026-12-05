# Mailflare sign-in analytics

Run `bash integrations/mailflare/apply.sh /path/to/mailflare` on a clean checkout
of [Mailflare `dd5df0d`](https://github.com/hieunc229/mailflare/tree/dd5df0d148b90f8a46995ca5d8ef98a3a49c04b1).
Apply the serving Worker's overlay, install from the upstream lockfile and build.
Verify `MAILFLARE_RUM_ENABLED="false"` in `dist/server/wrangler.json` before upload.

The SSR session check supplies the signed-out marker. The Worker restricts CSP and
insertion to eligible `/login` documents and sets `private, no-store`. The loader
checks the URL, referrer, GPC and browser session store. `spa: false` and full-document
navigation keep the beacon out of signed-in and password-reset views.

## Isolated acceptance

Use the exact-head `mailflare-rum-build` artifact. Set `APP_URL` to
`https://ts-two-web-next-<key>-mailflare.<account-subdomain>.workers.dev` and bind a
manual analytics site for that hostname. Use disposable storage, synthetic mail,
Cloudflare's all-pass Turnstile test secret and the artifact's test site key.
Omit live routes, queues, cron and external bindings.

Set `MAILFLARE_SMOKE_ORIGIN`, `MAILFLARE_SMOKE_EMAIL` (at `example.invalid`) and
`MAILFLARE_SMOKE_PASSWORD`. Run `node integrations/mailflare/smoke.mjs uninitialized`
with the flag on and an empty database. Apply the pinned migrations and seed the
synthetic mailbox. Run the same command with `off` and `on` and matching flags.
Delete and verify removal of the Worker, analytics site and fixture storage.

## Protected activation and rollback

- Verify live privacy coverage and qualify the exact build through the protected release gate. Keep automatic Web Analytics injection and Zaraz off for webmail.
- Capture the current Worker version. Build with the production Turnstile site key. Preserve `keep_vars`, the live D1 binding, sole `*/5 * * * *` cron, inbound retry/DLQ settings, and disabled `workers.dev` and previews. Read back the bindings, queues and domains.
- Set `MAILFLARE_RUM_ENABLED="true"` and bind `MAILFLARE_RUM_SITE_TOKEN` to the manual site for `webmail.two.gg`. Verify one script and a successful POST on canonical signed-out login, and absence with GPC and after sign-in. Watch sign-in and Worker health through the first scheduled run and at least 30 minutes.
- To roll back, redeploy through the protected path with `MAILFLARE_RUM_ENABLED="false"` or restore the captured version at 100%. Verify fresh login and GPC responses are beacon-free, test sign-in and update operations version pins.
