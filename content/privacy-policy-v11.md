## Who we are, and what this covers

Together We Own is an adult gaming community at togetherweown.com (two.gg and
www.two.gg redirect there, and go.two.gg handles short links). This policy
covers the community website, our go.two.gg short links, and our Discord bot
(TWO Bot): what data we collect, how we use it, who can see it, how we protect
it, and how you can opt out or request deletion. Discord, Steam, and third-party
game stores operate under their own privacy policies and terms. Our primary
databases and application services store data in the United States, with
requests routed globally through Cloudflare.

## What we store

Your primary account identity comes from Discord. Signing in uses Discord OAuth with two scopes — `identify`, so we know who you are, and `guilds.join`, so our bot can add you to the server in one click if you are not in it yet. If you separately choose to link other accounts, we ask Discord once for the `connections` scope, which lists the accounts you have connected to Discord (such as Twitch, YouTube, Xbox, PlayStation Network or Battle.net); we keep only the ones you choose to link. We never ask Discord for your email address or your list of servers, and there is no password column — Discord OAuth is the only way in. Your roles in our server are read by our own bot when you sign in, not through your sign-in.

Across the website, short links, and TWO Bot, we process these categories of
information:

- **Your Discord identity** — Discord user ID, display name (or username if
  you have no display name), avatar, and whether you are in our server. This
  is a cache of what Discord told us: it is overwritten from Discord on every
  sign-in, and it renders read-only — only your profile settings have an edit
  form.
- **What you write yourself** — your website profile details such as bio,
  games list, timezone, display preferences, and leaderboard visibility. This
  lives in a separate place the sign-in sync never touches, so signing in can
  never overwrite your bio.
- **Your sign-in session** — a record holding your Discord ID, name, avatar,
  whether you are in our server, and whether you are a moderator (worked out
  from your Discord roles when you sign in). Signing out ends it right away;
  the record is deleted after it expires.
- **Your event RSVPs** — which events you answered going, maybe or not going on
  the website, and when you answered. Separately, Discord `/rsvp` answers
  (going, interested or declined) are stored by our Discord bot and power a
  single best-effort reminder posted in the event's Discord channel during the
  final 15 minutes before start, never by DM.
- **Community submissions, support tickets and opt-in features** — information
  you choose to submit through website forms or Discord bot features, such as
  suggestions, looking-for-group posts, lobby notes, support tickets, or
  clearly labeled opt-in channels and commands where enabled. Private
  support-ticket transcripts live in Discord rather than the website database:
  staff-only, kept for 90 days, then deleted. Outside active automated
  moderation, explicit commands, support tickets, and clearly labeled opt-in
  features, we do not passively archive general Discord chat messages or
  private DMs, and we never join voice channels to listen or record voice
  audio or microphone streams.
- **Discord server, voice, Join-to-Create, presence, game and activity analytics (stored by our Discord bot)**
  — TWO Bot tracks server, voice, Join-to-Create temporary room, presence,
  game, and activity signals using real-time ephemeral state in memory and
  bounded historical records in the bot database. Depending on enabled server
  switches and your privacy preferences, this includes message and reaction counts, who reacted and how members voted in Discord polls, rolled-up typing activity counts, and message edit, delete and pin events (all without storing message text, what was typed, or voice channel status text), server changes such as roles, channels, emoji, stickers, soundboard sounds, integrations and webhooks, voice channel effects and status changes, voice join and leave timing,
  channel and thread activity, invite attribution, Join-to-Create room
  ownership and access controls, Lobby Starter and Rooms Sparked activity,
  automated `#voice-lobby` status cards (using Discord presence only when
  visible, optional member notes, and opt-in `@Voice Open` role pings),
  detected game activity trends, and XP, ranks, milestones, streaks, seasonal
  tiers, leaderboards, and earned badges such as `"Founding Regular"`. Raw presence, raw voice-state and other raw server event captures roll off after 30 days, cached Discord
  audit-log entries expire after 45 days, and detailed attendance sessions, individual reactions and poll votes,
  closed `#voice-lobby` beacon records, and detailed Spark pair events are
  pruned after 90 days; aggregate totals, streaks, XP, and badges stay until
  you opt out or request deletion.
- **Activity stats are not stored here at all.** Rank, tenure, milestones,
  Rooms Sparked totals, lobby-starter streaks, seasonal tiers, and earned
  badges are read live from the bot's records when a profile loads; if they
  cannot be read within half a second, the stats section is left out and the
  rest of the page still loads.
- **Optional Steam and external account linking, and public community game counts**
  — where enabled, you may optionally link a Steam account (using Steam OpenID,
  without changing Discord sign-in) or similar gaming account. We store your linked account identifiers, profile summary, the game data your account privacy settings let us read — such as owned games, playtime, recently played games, achievements and wishlist — whether a linked Twitch or YouTube channel is live, and sync-health fields in the United States. We combine linked account data with your TWO Bot activity to run your profile, community features and internal analytics; it is never shared with advertisers, and opting out or unlinking stops it. We do not collect information about your Steam friends.
  Unlinking removes synced Steam profile data from your member profile;
  diagnostic logs kept in Cloudflare Workers Logs to troubleshoot failed
  Steam syncs keep your SteamID64 for up to 7 days before aging out. To show
  how active a game is in the community, public game and deals pages may
  display community-level member player and ownership counts — including
  real integer counts of 1 to 4 members — built from periodic batched
  snapshots of visible Discord game activity, website profile games lists,
  and opted-in linked Steam accounts, with zero usernames, avatars, IDs, or
  real-time individual tracking, and excluding members who opt out.
- **Join attempts** — each time someone uses the one-click join, we note the
  outcome, the campaign tag on the link if there was one, a request ID, and
  the Discord ID once Discord has told us who you are. This is how we can
  tell whether joining works. Kept for 90 days, then deleted.
- **Rate-limit counters** — to stop abuse, sign-ins, sign-outs and form posts
  are counted against your IP address (profile and RSVP edits against your
  Discord ID instead). Five minutes is an age cutoff, not a deletion timer:
  an expired counter survives until a later request that runs cleanup deletes
  it, so counters can linger past five minutes on a quiet site.
- **Event searches** — the words searched for and how many results came back,
  with nothing that links a search to you: no user, no session, no IP
  address. Kept for 90 days, then deleted.
- **Leaderboard views** — the anonymous board-view log records which board
  was opened, its scope and season, and the result count, with no user,
  session or IP address. It is kept for 90 days. This is separate from
  member-data access auditing: when the member leaderboard reads other
  members' records, the access log records who viewed, when, and whose
  records were read, also for 90 days. Hot-zone boards use the anonymous
  board-view log without member-data access auditing. Whether you appear
  on leaderboards is kept on your profile, and you can switch it yourself.
- **Moderation, safety and rule enforcement** — to protect members and enforce
  community rules, we keep anti-raid join-risk signals, anti-nuke containment
  logs, automated moderation events,
  Discord AutoMod rule changes and actions (the rule, the action taken and the member, never the flagged message text), bans and ban reasons, bulk message deletions and reaction clears,
  Join-to-Create room access and vote-kick
  audit logs, profile or member reports where enabled, moderator edit
  histories, authorship marks on moderator-created content, and member-data
  access audit logs.
- **Purchases through Discord** — if you buy or subscribe to something we offer through Discord, Discord tells our bot what you bought and when (never your payment details). We keep these records for as long as tax and accounting rules require.

## How we use it

We use the information above solely for legitimate community and operational
purposes:

- **Operating and improving TWO** — authenticating members, syncing server
  roles, running Join-to-Create voice rooms, events, RSVPs, profiles, game
  catalogs, search, and site reliability across togetherweown.com, go.two.gg,
  and TWO Bot.
- **Moderation, safety and rule enforcement** — preventing raids, spam, abuse,
  and unauthorized access, enforcing server rules, investigating reports, and
  maintaining tamper-evident security and access audit logs.
- **Community analytics and game discovery** — measuring server engagement,
  voice activity, event attendance, and community game interest through
  bounded bot analytics and batched aggregate counts.
- **Honoring your choices and legal compliance** — applying opt-outs,
  processing account unlinks and deletion requests, and meeting applicable
  legal, tax, and abuse-prevention obligations.

## Service providers, automated tools and affiliates

We work with vetted third-party infrastructure and software service providers
that process data strictly on our behalf to host and run Together We Own —
such as Cloudflare (edge delivery, Workers, storage, and performance
analytics), PlanetScale (PostgreSQL hosting in the United States), Discord,
optional gaming-catalog or account APIs (such as Steam, IGDB, Twitch and YouTube where enabled), and internal automated workflow or AI service providers used to
operate approved community, support, or moderation tools.

We **never sell** your personal information, we never share member personal
data with third-party ad networks or data brokers for cross-context behavioral
advertising, and we **never allow member personal data or Discord messages to
be used to train or fine-tune third-party public AI models**. When any internal
automated workflow uses an AI provider, it runs only on approved inputs under
zero-training vendor terms, stripping member identifiers wherever possible.

**Affiliate links and disclosures.** Game pages, deal listings, and community
posts may contain outbound affiliate links to authorized third-party stores
(such as Humble Bundle and partner retailers). We display a plain-English
affiliate disclosure above those links on web pages and in posts, mark them
appropriately, and do not load third-party ad-network pixels on our site. If
you click through to a merchant site, that store's own cookies, checkout
flow, and privacy policy apply.

**Cookieless go.two.gg click counters.** Our `go.two.gg` short-link redirector
sets no cookies, strips incoming tracking query parameters by default, and
never records IP addresses, full browser User-Agent strings, geolocation, or
Discord IDs. When edge counting is enabled, Cloudflare Workers Analytics
Engine records only the short-link slug, UTC date, a closed coarse referrer
platform category, and Cloudflare's event timestamp for 3 months so we can see
which links perform well in aggregate; those counters are never joined to
individual join attempts or member identities.

## Who can see it

Member profiles are members-only. Signed in with Discord as a member of our
server, you can view any member's profile; logged out, you get a sign-in
prompt instead of a profile. Only you can edit your profile fields, opt-out
switches, and linked accounts. Public pages such as `/join`, `/games`, and
`/deals` show strictly community-level counts and catalog or deal details —
never individual usernames, Discord IDs, Steam IDs, badges, or real-time
member voice or game status.

On an event page, signed-in members see the names of the people going.
Moderators see every website RSVP through the admin panel. Individual website
RSVPs and member identities are not sent to Discord — background syncing to
Discord mirrors only public event details (such as title, time, location and
description). Separately, if you RSVP inside Discord with `/rsvp` as going or
interested, the bot posts at most one best-effort reminder in the event's
Discord channel (never a DM) with notification pings suppressed.

When a member opens another member's profile or an event page's list of who
is going, that look is written down: who viewed, when, and whose records.
Moderators see more through the admin panel, and every look there is written
down the same way. That access log is kept for 90 days. Changes moderators
make to events and featured content are kept in an edit history that records
which moderator made each change and what changed; each content row also keeps
its author's Discord ID as its authorship mark.

Private support-ticket transcripts live in Discord, not in this site's
database: staff-only, kept for 90 days, then deleted.

The member leaderboard is members-only. It ranks members by how many events
they answered going to (optionally for one season or one game) and, where
enabled, offers a **Rooms Sparked** board on the website and in Discord via
`/leaderboard`, showing only rank, display name, and those counts or badges
(never Discord user IDs in website responses, never join attempts, and no
dates). When it shows other members on the website, that look is written down
in the access log like any other look at members' records. You can opt out of
leaderboards at any time — switch it off on your profile, run `/privacy
leaderboard-opt-out` or `/privacy opt-out` in Discord, or DM a moderator or
open a private support ticket — and you leave every board and every count.

Inside Discord, members who can view `#voice-lobby` can see automated
open-lobby status cards, including your plain display name, voice channel
link, live game title only when your Discord presence is visible, and any
optional note you add. Use `/quiet` or the card's `"Go Quiet"` button to stop
automated cards for your current session or permanently.

## Cookies and tracking

Every cookie this site sets is its own: signed, `__Host-` prefixed, never
readable by scripts, and sent only to this site over HTTPS.

- `__Host-two_session` keeps you signed in. It holds a random token, not your
  details. It lasts 120 minutes, and the clock restarts, with a fresh token,
  each time you load a page that uses your sign-in; stay away for two hours
  and you are signed out. No session lasts more than 24 hours after you sign
  in: the absolute clock starts at login and page loads never extend past it.
  Signing out ends it.
- `__Host-two_session_status` lets other open tabs notice that you signed
  out. It can only check whether a session is still live and can never sign
  anyone in. It lasts as long as the session cookie.
- `__Host-two_oauth_state`, `__Host-two_join_state`, `__Host-two_login_next`,
  `__Host-two_login_intended`, `__Host-two_join_next`,
  `__Host-two_join_source`, `__Host-two_join_result` and
  `__Host-two_expired_write` carry one sign-in, join or form-retry journey:
  an anti-forgery code, the page to return you to, the join campaign tag, or
  a one-time result message. Each lasts at most 10 minutes, and none of them
  holds anything you typed.
- In browsers that cannot pass messages between tabs, the sign-out check
  stores only a timestamp in your browser's local storage — nothing about
  who you are.

There is no remember-me cookie on purpose: signing in again re-reads your
Discord roles, so a changed role takes effect at the next login instead of
lingering in a cookie.

There are no ads, advertising trackers, or cross-site tracking scripts on this
site, and no tracking cookies. To measure page-load speed and core web
performance, Cloudflare Web Analytics uses a lightweight, cookieless Real User
Monitoring beacon (`/cdn-cgi/rum`) injected by Cloudflare's edge on HTML
responses. It sets no cookies, uses no browser local storage, performs no
cross-site tracking or user fingerprinting, and does not store visitor IP
addresses — Cloudflare uses the IP address transiently at the nearest data
center to derive coarse country information and discards it. Beacon
measurements can include the page address path, referrer, and descriptions of
slow or shifting page elements. Cloudflare receives this data as our service
provider (as a processor under its customer data processing terms; Cloudflare's
own privacy policy also describes some processing it does for its own purposes).
Cloudflare retains unsampled Web Analytics data for 7 days and provides access
to aggregated trends for up to 6 months; that access window is not a promise
about when every Cloudflare record is deleted.

**Correction for legacy third-party tags.** Earlier versions of this policy
said there were no third-party analytics or advertising trackers on this site,
and no third-party scripts. That was inaccurate for an earlier period: our
operator reported that a legacy Cloudflare Zaraz setup delivered Google
Analytics 4, Google Ads and Meta pixel tags on this site, and that no consent
step was configured in Zaraz. The operator reported Zaraz tracking events on
3 November 2026 and a site-wide rule disabling Zaraz on 4 November 2026 at
about 06:16 UTC. The old tag settings still exist in our Cloudflare account;
keeping them does not mean they are running. We do not know how long those
tags were active, how many people they reached, what each event contained, or
what Google or Meta received or kept, and we do not claim earlier third-party
data was deleted. This correction does not turn any advertising tracking on.

The one third-party embed is the live lobby widget on the join page: an iframe
served by Discord showing who is online right now, loaded only when you click
to show it and sent no referrer. If it is unavailable, the page shows a plain
line of text from our own site instead. Avatars and other pictures load from
our own site, straight from Discord's image server (`cdn.discordapp.com`), or
— where enabled on game, deal, or Steam-linked pages — from authorized Steam or
game-catalog image servers, each told only that the request came from this
site. Any remote picture load discloses the viewer's IP address to the server
it loads from. Our own application adds no JavaScript to this policy page.
Cloudflare's security service can still add a small script of its own to
pages, including this one, to tell people apart from automated traffic, and
Cloudflare's edge may still inject its cookieless page-speed beacon unless
`/privacy` is excluded in Cloudflare Web Analytics rules. Elsewhere on the
site, interactivity comes from small first-party scripts served from this site,
such as the copy-link button and the RSVP button on event pages.

The site runs on Cloudflare, which handles each request (including your IP
address) to deliver the page. Our own request logs record the page route,
the response status, how long it took and which Cloudflare data center
served it — never your IP address or who you are.

## Deletion

Ask anytime to be removed — DM a moderator or open a private support ticket —
and we delete your rows: your member record, profile, RSVPs, sign-in sessions
and join attempts, along with any linked Steam or external account data and
website preferences. Signing in again later starts a fresh record.

Two evidence records are exceptions, because they are kept tamper-proof as
evidence and are not edited on request. The access log (who looked at whose
records, described above) is not rewritten for one person; it deletes itself
after 90 days. The moderator edit history keeps the name of the moderator who
made each change.

Two further traces also stay, and neither is erased with your rows. Moderator
content you authored keeps your Discord ID on the content row as its
authorship mark (described above): that mark is your identifying data, and it
lasts as long as the content row does. Residual rate-limit counters keyed to
your Discord ID (described above) are not deleted with your rows either; they
are cleaned up lazily when a later request that runs cleanup arrives, so an
expired counter can linger until such a request arrives. Similarly, Steam sync
diagnostic logs naming your SteamID64 age out of Cloudflare Workers Logs within
7 days and are not removed sooner by unlinking or erasure. Purchase records kept for tax and accounting are also not removed by erasure until that period ends.

You also have direct self-service opt-out and erasure controls: on the website,
you can toggle leaderboard visibility, unlink Steam or external accounts, or
opt out of community game-count snapshots (excluding you from future batched
snapshots); in Discord, `/quiet` stops automated lobby cards, `/privacy
leaderboard-opt-out` removes you from Discord and website leaderboards, and
`/privacy opt-out` deletes stored per-server bot analytics and blocks future
analytics persistence while leaving moderation, safety, and delivery records
unchanged. Running `/privacy delete` in Discord queues server-scoped erasure
of your bot records (completed within 72 hours and tracked with `/privacy
deletion-status` and `/privacy deletion-receipt`), removing solo-seeding
daily totals, Spark pair events where you were either the starter or the first
joiner, lifetime and seasonal seeding stats, XP/ranks/badges, `#voice-lobby`
beacon records, and opt-out preference rows, subject to the bot's retained
analytics-suppression, moderation/safety, and minimal audit-receipt records.
Future voice or server activity after bot erasure starts fresh unless you
re-apply `/quiet` or opt-out switches, and messages already posted in Discord
channels stay in Discord unless removed there by a moderator.

Depending on where you live (including under GDPR, UK GDPR, and California's
CCPA/CPRA), you may request access, correction, deletion, restriction, or
opt-out of optional data uses without discrimination by opening a private
support ticket or messaging a moderator.

## Changes to this policy

A material change ships as a new numbered version of this page. The previous
versions stay in the site's public history, so you can see exactly what
changed.

Version 3 adds the member leaderboard and its opt-out: a members-only board that ranks members by going RSVPs for published events, filterable by season, scope and game. It uses anonymous board-view telemetry, separately from viewer-linked member-data access auditing when it reads other members' records. It never counts join attempts, and opting out removes a member from every board and every count.

Version 4 names the two further Deletion traces alongside the two tamper-proof evidence records: moderator-content authorship marks (a Discord ID kept with the content row) and residual Discord-keyed rate-limit counters (cleaned up lazily when a later request that runs cleanup arrives). The five deleted row categories are unchanged, and no retention period changed.

Version 5 clarifies that anonymous board-view telemetry and viewer-linked member-data access auditing are separate records. No collection, erasure category or retention period changes.

Version 6 caps every sign-in at an absolute 24 hours after login: page loads still restart the sliding window with a fresh token, but renewal never extends past the absolute clock, so a changed Discord role takes effect no later than the next login after the cap. No collection, erasure category or retention period changes.

Version 8 names togetherweown.com as the canonical domain (with two.gg redirecting to it), corrects earlier versions to disclose legacy Google Analytics 4, Google Ads and Meta tags delivered through Cloudflare Zaraz (reported disabled on 4 November 2026) and Cloudflare's security script, discloses cookieless Cloudflare Web Analytics (`/cdn-cgi/rum`) page-speed measurement (no cookies, no stored IPs, 7 days unsampled and up to 6 months aggregated access window in Cloudflare), updates the join-page Discord preview wording to click-to-load, removes unshipped waitlist claims, clarifies that website-to-Discord syncing mirrors event details rather than individual RSVPs, and describes the Discord bot's 15-minute channel-only `/rsvp` reminders. It does not turn on any advertising tracking, claim earlier third-party data was deleted, or change member-record deletion. Version 7 was an unpublished draft for future public profiles and Steam linking and was never in effect.

Version 9 discloses TWO Bot's Lobby Starter solo-voice tracking, Rooms Sparked pair events, `"Founding Regular"` badges and seasonal tiers, automated `#voice-lobby` status cards (showing live game presence only when visible and using opt-in `@Voice Open` role pings only), pruning of closed beacon records and detailed Spark pair events after 90 days by the bot's retention job, `/quiet` and `/privacy` controls including `/privacy delete` erasure across both starter and joiner Spark records, and strict boundaries keeping voice-seeding and Rooms Sparked data off external ad networks and off public `/join` (never joining voice channels or recording audio). It also updates the policy-changes notice so material changes ship directly as numbered versions of this page. Website deletion categories and retention periods are unchanged, and Version 7 remains an unpublished draft.

Version 10 replaces hyper-specific legacy restrictions with durable broad operational categories covering website and community operations, moderation and rule enforcement, full Statbot-grade Discord server, voice, Join-to-Create, presence, game, and activity analytics (real-time ephemeral tracking plus bounded retention of 30 days for raw presence/voice captures, 45 days for cached audit entries, and 90 days for detailed attendance, beacons, Spark pair events, and Discord support-ticket transcripts), optional Steam and external account linking stored in the United States (with 7 days Workers diagnostic log age-out) and public community game counts including real counts of 1 to 4 members with opt-out, vetted vendor and AI service providers (never selling personal data and never training third-party public AI models), affiliate links and FTC disclosures, cookieless `go.two.gg` click counters retained 3 months in Cloudflare Workers Analytics Engine, and unified self-service deletion (completed within 72 hours for Discord bot erasure) and opt-out rights. Version 7 remains an unpublished draft.

Version 11 adds an optional `connections` scope for linking other accounts, Steam achievements and wishlists, Twitch and YouTube live status, combining linked account data with bot activity, reaction and poll-vote records, rolled-up typing counts, message edit/delete/pin and server-change events without message text, AutoMod actions without flagged text, and Discord purchase records kept for tax purposes.
