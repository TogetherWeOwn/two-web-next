# Security

Report vulnerabilities privately through GitHub:
[report a vulnerability](https://github.com/TogetherWeOwn/two-web-next/security/advisories/new). The
[security policy](.github/SECURITY.md) covers disclosure and safe harbor.

The rest of this file is for agents and maintainers auditing TWO web or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[architecture](docs/architecture.md), [threat model](docs/threat-model.md),
in their area.

## The model in one paragraph

Members sign in with Discord; OAuth state and return cookies are signed, session tokens are stored hashed, rotated on authenticated reads and revoked on logout, and the Discord access token is never stored. Moderator status comes from Discord role IDs at sign-in, and a blank allowlist or failed lookup denies it. Reads of another member's data are recorded and refused when recording fails. The QA sign-in route works only on staging with its configured token. Production secrets live in Cloudflare and the protected `production` environment; tests only reach a disposable database. Details: [threat model](docs/threat-model.md).


## How to audit and triage

- Name the precondition first: a visitor (anyone on the internet), a signed-in member, a moderator, or a maintainer with production access.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the attacker gains: acting as another member, moderator rights, reading another member's data, sessions or secrets, or changing events and RSVPs they do not own.
- Score severity with CVSS v3.1 and report it with GitHub's advisory levels: critical (9.0–10.0),
  high (7.0–8.9), moderate (4.0–6.9) or low (0.1–3.9).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Testing](docs/internals/15_testing.md#what-to-test) describes. Do not run a PoC against
  the production PlanetScale Postgres database (Hyperdrive `DB`) and the bot's database (`BOT_DB`) or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
