# Dynamic Workers PR preview trial

The pilot measures whether a single workers.dev Worker can make side-by-side reviews faster by loading exact SvelteKit PR builds from a private R2 bucket. The full isolated test site remains the release qualification path.

## Setup

- The build job bundles each exact PR head with the repository's existing SvelteKit and Wrangler toolchain. It runs without a Cloudflare credential.
- The loader executes the bundled JavaScript with networking disabled. It exposes a read-only, SHA-scoped asset service backed by the trial R2 bucket. It supplies no Postgres, Discord, queue or application credentials.
- Each SHA URL serves GET and HEAD requests. The outer Worker removes incoming credentials, restricts redirects to the preview origin, and uses a document sandbox. R2 serves the built asset bytes through a separate code path.
