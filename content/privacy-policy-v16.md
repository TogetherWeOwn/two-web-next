## Who we are, and what this covers

Together We Own is an adult gaming community at togetherweown.com (two.gg and
www.two.gg redirect there, and go.two.gg handles short links).
This policy covers the community website, our go.two.gg short links, our Discord bot (TWO Bot), our webmail sign-in page at webmail.two.gg, and our network status page: what data we collect, how we use it, who can see it, how we protect it, and how you can opt out or request deletion.
Discord, Steam, and third-party
game stores operate under their own privacy policies and terms. Our primary
databases and application services store data in the United States, with
requests routed globally through Cloudflare.

Together We Own ("TWO", "we", "us") is operated by TWO Gaming LLC, a Texas limited liability company, 709 Stewart St, Killeen, TX 76541, USA. TWO Gaming LLC decides how the personal data described in this policy is used and is responsible for it (the "controller"). For any privacy question or request, open a private support ticket in our Discord server or message a moderator. You can also write to us at the address above.

## What we store

Your primary account identity comes from Discord. Signing in uses Discord OAuth with two scopes — `identify`, so we know who you are, and `guilds.join`, so our bot can add you to the server in one click if you are not in it yet. If you separately choose to link other accounts, we ask Discord once for the `connections` scope, which lists the accounts you have connected to Discord (such as Twitch, YouTube, Xbox, PlayStation Network or Battle.net); we keep only the ones you choose to link. We never ask Discord for your email address or your list of servers, and there is no password column — Discord OAuth is the only way in. The only email address we hold is one you choose to type in yourself for optional price alerts (described below). Your roles in our server are read by our own bot when you sign in, not through your sign-in.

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
- **Your last sign-in date** — this applies once we begin recording it, which happens only after this version of the policy takes effect. Each time you sign in, we save your Discord ID with the date and time, replacing the previous one. We keep one date per person, not a history. We do this for everyone who signs in, even if you have no game lists and even while the 12-month clean-up is off. When we confirm this recording is working, anyone who already has a wishlist or ignore list, saved editions or an alert email address but no date yet is given the date of that confirmation instead. We use it only to decide when the 12-month clean-up may delete inactive wishlist entries, saved editions, price alerts and confirmed alert email addresses. Signing out or the end of your session does not delete it. We keep it until your data is deleted on request.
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
  staff-only, kept for 2 years, then deleted. Outside active automated
  moderation, explicit commands, support tickets, and clearly labeled opt-in
  features, we do not passively archive general Discord chat messages or
  private DMs, and we never listen to or record voice audio or microphone
  streams. Our bot joins voice channels only to play music (see "Discord bot: music").
- **Discord server, voice, Join-to-Create, presence, game and activity analytics (stored by our Discord bot)**
  — TWO Bot tracks server, voice, Join-to-Create temporary room, presence,
  game, and activity signals using real-time ephemeral state in memory and
  bounded historical records in the bot database. Depending on enabled server
  switches and your privacy preferences, this includes message and reaction counts, who reacted and how members voted in Discord polls, rolled-up typing activity counts, and message edit, delete and pin events (all without storing message text, what was typed, or voice channel status text), server changes such as roles, channels, emoji, stickers, soundboard sounds, integrations and webhooks, voice channel effects and status changes, voice-channel activity (the times you join, leave or move between voice channels, and whether your mute, deafen, camera or screen share is on),
  channel and thread activity, invite attribution, Join-to-Create room
  ownership and access controls, Lobby Starter and Rooms Sparked activity,
  automated `#voice-lobby` status cards (using Discord presence only when
  visible, optional member notes, and opt-in `@Voice Open` role pings),
  detected game activity trends, and XP, ranks, milestones, streaks, seasonal
  tiers, leaderboards, and earned badges such as `"Founding Regular"`. Raw presence records, raw voice-channel activity records (join, leave and move times and mute, deafen, camera and screen-share on/off, never any sound) and other raw server event captures roll off after 13 months (so we can compare activity year over year, rebuild stats after a fault and check disputes), cached Discord audit-log entries expire after 2 years (moderation and safety history), and detailed attendance sessions, individual reactions and poll votes, closed `#voice-lobby` beacon records, and detailed Spark pair events are pruned after 25 months (two full seasons of comparison and badge checks); aggregate totals, streaks, XP, and badges stay until
  you opt out or request deletion. TWO Bot never listens to, records or stores anyone's voice or audio in voice channels; we only record when someone joins, leaves or moves between voice channels and whether their mute, deafen, camera or screen-share setting is on.
- **Your welcome record (stored by our Discord bot)** — when TWO Bot sends you its optional welcome, it saves your Discord user ID, the server, the channel it used and the time, so it does not repeat the prompt. This record has no scheduled expiry: it is not one of the raw captures above that roll off on a schedule. Until a server gets the updated welcome, the record is cleared when you leave that server. With the updated welcome, if you skip the welcome, the record stays when you leave, so you are not mentioned again if you rejoin; you can still open it yourself with `/reopen`. If you pick games or a session after the prompt, even later, the record is cleared the next time you leave.
- **Your level reward role choice (stored by our Discord bot)** — once level role choices are available in a server, the bot gives you new level reward roles only if you choose them. Being active, including sitting quietly in voice, never turns them on for you. Use `/privacy level-roles-opt-in` to turn them on, or `/privacy level-roles-opt-out` to turn them off and ask the bot to remove the level reward roles you hold. The bot saves your Discord user ID, the server, your latest choice and when it changed, and keeps it after you leave the server. Unlike the raw captures above, it has no scheduled expiry. Analytics opt-out (`/privacy opt-out`) does not change this choice.
  Both records are deleted when your `/privacy delete` request is processed, or when a server's data is purged after the bot is removed from that server.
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
- **Account game lists (optional)** — where enabled, when you are signed in you can keep a wishlist and an ignore list of games from our catalog, and save specific store editions of a game. For each game on your wishlist or ignore list we store your member ID, the game, which list it is on and when you added it; a game can be on only one of the two lists. For each saved edition we store your member ID, the game, the store, the store's product ID, the store region, the edition and platform names the store gives, and when you saved it. Only you can see your lists and saved editions, on your own profile while signed in. Other members and visitors cannot see them, and we never share them with advertisers. Wishlists also feed two community game rankings, with no names or IDs: "most wanted" counts the members who have a game on their wishlist, and "trending" counts the members who added it in the last 7 days. A game is ranked on either only once at least 10 members count toward it, and each count is rounded down to a multiple of 5 before ranking. Your wishlist is left out if you have opted out of community game counts. These rankings are separate from the player and ownership counts described above, and saved editions and ignore lists are not counted. Copying games saved in this browser to your wishlist adds only the whole games you choose, not their editions. Removing a game from your wishlist or ignore list deletes that entry and any price alert on it, but keeps any saved editions of that game. Removing a saved edition deletes only that store, product and region, and leaves your wishlist and other editions as they are. If a game is delisted from our catalog, only you still see it, marked as no longer listed. Its wishlist or ignore entry is cleared the next time you add, move or remove a game on your wishlist or ignore list, or set or clear a price alert. Its saved editions are kept like any other saved edition. If we delete a game from our catalog, every list entry and saved edition for it is deleted. Where this clean-up is on, a wishlist entry is deleted once 12 months, counted in UTC calendar months, have passed since you added it, since you last set a price alert on it and since you last signed in, with no sign-in session started in that time. A saved edition is deleted on the same schedule, counted from when you first saved it and when you last signed in, even if the game is not on your wishlist. For wishlist entries, saved editions, price alerts and confirmed alert email addresses, the 12 months never start before the date we confirmed that sign-ins were being recorded reliably, so older ones may be kept longer. Until that clean-up is on, wishlist entries and saved editions stay until you remove them, the game is deleted from our catalog, or your account is deleted. Two exceptions apply to wishlist entries: a delisted game's entry is cleared as described above, and moving a game to your ignore list ends its wishlist entry. Ignore entries have no time limit. One stays until you remove it or move the game to your wishlist, until it is cleared after delisting as described above, or until the game is deleted from our catalog or your account is deleted. Everything here is deleted with your account when it is deleted or erased.
- **Price alerts (optional)** — where enabled, you can set a price alert on a
  game on your wishlist. For each alert we store the game, your target price,
  your member ID, whether you want a Discord DM, an email or both, and when you
  set the alert. When the game's price is at or below your
  target, TWO Bot sends you a Discord DM, or we email your confirmed alert
  email address. Each alert is used once per delivery method: after we send it, or in some cases try to, we turn that method off. An alert is deleted when no delivery method is left, when you remove it, when its wishlist entry is removed or cleared, when you move the game to your ignore list, and with your account when it is deleted or erased. Where the 12-month clean-up is on, an alert is also deleted once 12 months have passed since you added the game, since you last set the alert and since you last signed in, with no sign-in session started in that time.
- **Alert email address (optional)** — if you choose email alerts, you type in
  an email address and confirm it before we send alerts to it. We use it only
  to send your price alerts and the messages that confirm or manage them. An
  address you have not confirmed is deleted after 7 days. The address is
  deleted when you unsubscribe, when you turn off email alerts, or when your
  account is deleted. Where the 12-month clean-up is on, a confirmed address is also deleted once 12 months have passed since you confirmed it and since you last signed in, with no sign-in session started in that time.
- **Join attempts** — each time someone uses the one-click join, we note the
  outcome, the campaign tag on the link if there was one, a request ID, and
  the Discord ID once Discord has told us who you are. This is how we can
  tell whether joining works. Kept for 13 months (to compare how joining works year over year and to spot abuse), then deleted.
- **Rate-limit counters** — to stop abuse, sign-ins, sign-outs and form posts
  are counted against your IP address (profile and RSVP edits against your
  Discord ID instead). Five minutes is an age cutoff, not a deletion timer:
  an expired counter survives until a later request that runs cleanup deletes
  it, so counters can linger past five minutes on a quiet site.
- **Event searches** — the words searched for and how many results came back,
  with nothing that links a search to you: no user, no session, no IP
  address. Kept for 25 months, then deleted.
  The search words can also appear in the page address that our measurement script and request logs record (described under Cookies and tracking), which age out within 7 days.
- **Leaderboard views** — the anonymous board-view log records which board
  was opened, its scope and season, and the result count, with no user,
  session or IP address. It is kept for 25 months. This is separate from
  member-data access auditing: when the member leaderboard reads other
  members' records, the access log records who viewed, when, and whose
  records were read, for 2 years. Hot-zone boards use the anonymous
  board-view log without member-data access auditing. Whether you appear
  on leaderboards is kept on your profile, and you can switch it yourself.
- **Moderation, safety and rule enforcement** — to protect members and enforce
  community rules, we keep anti-raid join-risk signals, anti-nuke containment
  logs, automated moderation events,
  Discord AutoMod rule changes and actions (the rule, the action taken and the member, never the flagged message text), bans and ban reasons, bulk message deletions and reaction clears,
  Join-to-Create room access and vote-kick
  audit logs, profile or member reports where enabled, moderator edit
  histories, authorship marks on moderator-created content, and member-data
  access audit logs. We keep these moderation and safety records, including our own records of bans and ban reasons and moderator edit histories, for 3 years after the event or change, then delete them. Two items in this list keep their own periods: the member-data access log is kept for 2 years (see "Who can see it"), and an authorship mark lasts as long as its content row (see "Deletion"). The separate cached copy of Discord's audit log expires after 2 years, as described above.
- **Purchases through Discord** — if you buy or subscribe to something we offer through Discord, Discord tells our bot what you bought and when (never your payment details). We keep these records for as long as tax and accounting rules require.

## Discord bot: music

TWO Bot can play music in our voice channels. The music comes from NNTune, a music service run by the same team as TWO, through a dedicated TWO account. Here is what the music feature keeps about you and what it never does.

**What it keeps**

- **Your favorites:** your Discord user ID and the tracks you saved as favorites.
- **Whether you've chosen to be named:** by default, a track picked from your favorites shows "from a member's favorites". Your name appears only if you turn that on.
- **Your playlists:** your Discord user ID, the names you give your playlists and the tracks in them. Your playlists are private to you.
- **The server's recent plays:** for each server, a list of the last 200 songs played, each with the track, when it played, and who asked for it (your Discord user ID), or that autoplay picked it. Older entries drop off as new songs play, and nothing stays on this list longer than 90 days.

We don't count your plays or build a profile of your taste from any of this.

We keep your favorites, naming choice and playlists until you remove them, leave the server, or ask us to delete them. Your entries in the recent-plays list go when they drop off, when the server's staff clear the list, when you leave the server, or when you ask us to delete your data.

**Song requests, the queue and recent plays**

When you ask for a song, the "now playing" card and the queue show your Discord name next to it (for example `03・@you`), so the people in that server can see who asked, just as they can see the command you used. This doesn't notify you or anyone else. The server's History view shows the recent-plays list the same way, to members of that server. Songs autoplay picks are shown as "Autoplay" or "Community Radio · from a member's favorites" (with a name only if that member chose to be named), and the recent-plays list never records whose favorites they came from.

The live queue exists only while music is playing and is gone after the session. DJs and server staff can clear the queue or the whole recent-plays list. Short-lived technical logs (an error with the command that caused it, for example) follow the same limits as the rest of the bot's operational records described above.

**Autoplay**

Autoplay is a setting for the whole server, managed by the server's staff. It isn't something each member turns on. When the queue runs out it can stay off, play similar songs chosen from our own music catalogue (this uses no member data), or play Community Radio. Community Radio shuffles tracks from the favorites of the members who are in that voice channel at that moment and not deafened. Your favorites are only used while you're in the channel. Anyone else sees "from a member's favorites" unless you chose to be named. Your favorites are what Community Radio draws on, so you decide what goes in: remove any track you don't want played, or clear your whole list.

**What it uses only in the moment, and never stores**

To choose what to play, the bot looks at who is in the voice channel right now and whether each person is deafened. Members who are deafened aren't counted. Muted members still are, because muted only means not speaking. The bot reads this at the moment it picks a track, or to pause when a channel empties. It doesn't save it and doesn't add it to your activity records.

**What it never does**

The bot joins a voice channel only to play audio into it. It never listens to, receives, records or transcribes anyone's voice.

**Searching, cover art and NNTune**

When you search for a song, your search text stays inside TWO: the bot matches it against its own copy of the track list and never sends it to NNTune. The bot asks NNTune only for music, song details and cover images, using track, album or artist identifiers, never anything about you. Cover and artist images are links NNTune provides; Discord loads them through its own image proxy, and TWO doesn't download artwork itself.

**Who can see your music data**

You can see and manage your own favorites and playlists. Other members see a track came from your favorites only if you chose to be named, and they can't see or play your playlists. Members of a server see who asked for songs on the card, in the queue and in that server's recent plays. Moderators don't browse members' favorites or playlists. They see them only when handling a deletion or support request you started. None of this appears on the website.

**Turning it off and deleting it**

Remove favorites one by one, clear your whole list, or rename and delete playlists at any time with the music commands. `/privacy delete`, a DM to a moderator or a private support ticket deletes your favorites, your naming choice, your playlists and your entries in the recent-plays list, together with your other bot data, and removes your name from a queue that's playing at the time. Leaving the server deletes them too. To make sure a delayed or repeated request can't bring deleted music data back, we keep a one-way scrambled code for you in that server and the time of the deletion. It's still linked to you if someone has your Discord ID, it contains no favorites, playlists, plays or other content, and it's kept only while music data can be saved or restored for that server. Your deletion receipt lists it separately.


## How we use it

We use the information above solely for legitimate community and operational
purposes:

- **Operating and improving TWO** — authenticating members, syncing server roles, running Join-to-Create voice rooms, events, RSVPs, profiles, game catalogs, search, and site reliability across togetherweown.com, go.two.gg, and TWO Bot. This includes measuring how fast and how well every page and command works (signed-in, member and admin pages included), keeping request and error logs and traces, and giving you a reference code when something fails so we can find and fix that exact request. Our team and the automated tools and AI assistants that help us run TWO read these records only to find and fix problems and to improve the service.
- **Moderation, safety and rule enforcement** — preventing raids, spam, abuse,
  and unauthorized access, enforcing server rules, investigating reports, and
  maintaining tamper-evident security and access audit logs.
- **Community analytics and game discovery** — measuring server engagement,
  voice activity, event attendance, and community game interest through
  bounded bot analytics and batched aggregate counts.
- **Price alerts you ask for** — checking the price of games you set alerts
  on, and telling you by Discord DM or email when a price reaches your target.
- **Honoring your choices and legal compliance** — applying opt-outs,
  processing account unlinks and deletion requests, and meeting applicable
  legal, tax, and abuse-prevention obligations.

## Service providers, automated tools and affiliates

We work with vetted third-party infrastructure and software service providers
that process data strictly on our behalf to host and run Together We Own —
such as Cloudflare (edge delivery, Workers, storage, performance and usage analytics, and request, error and trace logs), PlanetScale (PostgreSQL hosting in the United States), Discord, an email delivery provider (only for price alerts and the messages that confirm or manage them),
optional gaming-catalog or account APIs (such as Steam, IGDB, Twitch and YouTube where enabled), NNTune, the music service run by the same team as TWO, for music, song details and cover image links (identifiers only, never member data), and Discord's media proxy, which loads those image links, and internal automated workflow or AI service providers used to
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
sets no cookies and strips incoming tracking query parameters by default. Its click counters never record IP addresses, full browser User-Agent strings, geolocation, or Discord IDs. Like our other services, it keeps request and error logs for up to 7 days (described under Cookies and tracking) to find and fix problems. When edge counting is enabled, Cloudflare Workers Analytics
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
down the same way. That access log is kept for 2 years. Changes moderators
make to events and featured content are kept in an edit history that records
which moderator made each change and what changed; each content row also keeps
its author's Discord ID as its authorship mark.

Private support-ticket transcripts live in Discord, not in this site's
database: staff-only, kept for 2 years, then deleted.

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
- `__Host-two_guest_games_` cookies remember the game editions you save on a game page whether you are signed in or not. Each saved edition has its own cookie, named `__Host-two_guest_games_` followed by its store and store product. One is set only when you press the save button. It holds the game's name, its page on this site, and the edition, platform, store, store product and region you picked. These cookies hold nothing about who you are: no account, Discord ID or tracking code. Only this browser keeps them. Each lasts 365 days from when you saved that edition. Saving an edition already on the list, or removing one that is not on it, changes nothing. Removing a saved edition takes it off the list and deletes its cookie. Signing out does not remove the list. Clearing this site's data in your browser deletes them. When you are signed in, your profile offers to copy the games you tick to your account wishlist. Nothing is copied unless you choose it. Copied games become part of your account game lists, and they also stay in this browser until you remove them or they expire.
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

There are no ads, advertising trackers, or cross-site tracking scripts on this site, and no tracking cookies. To see how the site performs and is used, so we can find problems and make it better, Cloudflare Web Analytics adds a small cookieless measurement script (Real User Monitoring, reporting to `/cdn-cgi/rum`) to every page we serve on the community website, including signed-in, member, admin pages and this policy page, and to our network status page and the sign-in page of our webmail at webmail.two.gg. It is never added to pages you see after signing in to webmail, so it never reports your mailbox, messages or searches. It sets no cookies, uses no browser local storage, does no cross-site tracking or user fingerprinting, and does not store visitor IP addresses: Cloudflare uses the IP address briefly at the nearest data center to work out a country and then discards it. Each report can include the page address (which can contain a member's profile address or the words typed into a search), the referring page, browser and device type, country, page-load and responsiveness timings, and descriptions of slow or shifting page elements. It does not include your name, Discord ID or what you type into forms. Cloudflare receives this data as our service provider (as a processor under its customer data processing terms; Cloudflare's own privacy policy also describes some processing it does for its own purposes). Cloudflare keeps unsampled Web Analytics data for 7 days and gives access to aggregated trends for up to 6 months; that access window is not a promise about when every Cloudflare record is deleted. If your browser sends a Global Privacy Control signal, we do not add this script.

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
it loads from. Our own application adds no JavaScript to this policy page. Cloudflare adds two small scripts of its own to pages, including this one: its security check, which tells people apart from automated traffic, and the cookieless measurement script described above. Elsewhere on the
site, interactivity comes from small first-party scripts served from this site,
such as the copy-link button and the RSVP button on event pages.

The site and TWO Bot run on Cloudflare, which handles each request (including your IP address) to deliver it. To find and fix problems, our services keep request, error and trace logs in Cloudflare. For each request or bot command, these can record the page address or command, the response and how long each step took, which Cloudflare data center handled it, browser and device details and your IP address, error details, a reference code for that request, and (when you are signed in or use a bot command) your Discord ID. These logs never contain passwords, sign-in tokens, invite keys or the text of Discord messages. They are kept for up to 7 days and then age out; we may keep aggregate counts (such as errors per page per day) longer, with no link to any person. When something goes wrong, the error page or the bot's reply shows a short reference code. If you send it to us, we can look up that exact request. The code itself says nothing about who you are.

## Deletion

Ask anytime to be removed — DM a moderator or open a private support ticket —
and we delete your rows: your member record, profile, RSVPs, sign-in sessions, last sign-in date
and join attempts, along with any linked Steam or external account data, price
alerts, your alert email address and website preferences. Signing in again later starts a fresh record.
Separately, records collected before Version 12 took effect are still deleted on the shorter schedule stated in the version of this policy in force when they were collected.

Two evidence records are exceptions, because they are kept tamper-proof as
evidence and are not edited on request. The access log (who looked at whose
records, described above) is not rewritten for one person; it deletes itself after 2 years. The moderator edit history keeps the name of the moderator who made each change until it is deleted 3 years after that change.

Two further traces also stay, and neither is erased with your rows. Moderator
content you authored keeps your Discord ID on the content row as its
authorship mark (described above): that mark is your identifying data, and it
lasts as long as the content row does. Residual rate-limit counters keyed to
your Discord ID (described above) are not deleted with your rows either; they
are cleaned up lazily when a later request that runs cleanup arrives, so an
expired counter can linger until such a request arrives. Similarly, Steam sync
diagnostic logs naming your SteamID64 age out of Cloudflare Workers Logs within
7 days and are not removed sooner by unlinking or erasure. Request, error and trace logs (described under Cookies and tracking) likewise age out within 7 days and are not removed sooner by erasure. Purchase records kept for tax and accounting are also not removed by erasure until that period ends.

You also have direct self-service opt-out and erasure controls: on the website,
you can toggle leaderboard visibility, remove price alerts, turn off email
alerts, unlink Steam or external accounts, or
opt out of community game-count snapshots (excluding you from future batched
snapshots); in Discord, `/quiet` stops automated lobby cards, `/privacy
leaderboard-opt-out` removes you from Discord and website leaderboards, and
`/privacy opt-out` deletes stored per-server bot analytics and blocks future
analytics persistence while leaving moderation, safety, and other delivery records
unchanged; it also clears your welcome record and stops future welcome prompts in that server, and it does not change your level reward role choice. Once level role choices are available in a server, `/privacy level-roles-opt-in` turns new level reward roles on and `/privacy level-roles-opt-out` turns them off and asks the bot to remove the level reward roles you hold. Running `/privacy delete` in Discord queues server-scoped erasure
of your bot records (completed within 72 hours and tracked with `/privacy
deletion-status` and `/privacy deletion-receipt`), removing solo-seeding
daily totals, Spark pair events where you were either the starter or the first
joiner, lifetime and seasonal seeding stats, XP/ranks/badges, `#voice-lobby`
beacon records, music favorites, the music naming choice, music playlists and your entries in a server's recent music plays, your welcome record, your level reward role choice, and opt-out preference rows, subject to the bot's retained
analytics-suppression, moderation/safety, and minimal audit-receipt records.
We keep a scrambled per-server code and the deletion time so deleted music data can't be restored by a delayed request (see "Discord bot: music").
Future voice or server activity after bot erasure starts fresh unless you
re-apply `/quiet` or opt-out switches, and messages already posted in Discord
channels stay in Discord unless removed there by a moderator.

Depending on where you live (including under GDPR, UK GDPR, California's CCPA/CPRA and other US state privacy laws, including Texas), you may request access, correction, deletion, a copy of your data, restriction, or opt-out of optional data uses, without discrimination, by opening a private support ticket, messaging a moderator, or writing to TWO Gaming LLC at the address under "Who we are". We answer within one month (45 days for US state requests) and may need to confirm it is you. In the EU, EEA and UK you may also complain to your data protection authority.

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

Version 12 extends Cloudflare's cookieless measurement script to every page, including signed-in, member and admin pages and this policy page, and lists what each report can include. It discloses request, error and trace logs across the website, go.two.gg and TWO Bot (kept up to 7 days, with your Discord ID when you are signed in, and never passwords, tokens, invite keys or message text), and the reference codes shown when something fails. It adds no cookies, no advertising trackers and no third-party tags, and does not change member-record deletion. It also lengthens how long some records are kept, each for a stated reason (see the periods above): raw presence, voice-channel activity (join, leave and move times and mute, deafen, camera and screen-share on/off, never sound) and server events 13 months; detailed attendance, reactions, poll votes, lobby and Spark records 25 months; cached Discord audit-log entries, support-ticket transcripts and the member-data access log 2 years; join attempts 13 months; anonymous event-search and leaderboard-view logs 25 months; and it sets a 3-year limit for moderation and safety records, including moderator edit histories. Records collected before Version 12 took effect are still deleted on the shorter schedule that applied when they were collected. It also states plainly that TWO Bot never listens to, records or stores anyone's voice or audio. It also names TWO Gaming LLC, a Texas limited liability company, as the operator and controller, with a postal address for privacy requests.

Version 13 adds optional price alerts: what each alert stores, delivery by Discord DM or email, and when alerts are deleted. It adds an optional alert email address that you type in and confirm, used only for price alerts, with its own deletion rules, and adds price alerts and that address to the Deletion list. We still never ask Discord for your email address, and Discord sign-in remains the only way in.

Version 14 extends Cloudflare's cookieless measurement script to our network status page and to the sign-in page of our webmail at webmail.two.gg (never to pages after webmail sign-in), and adds both to the services this policy covers. It adds no cookies, no advertising trackers and no third-party tags.

Version 15 adds TWO Bot's music feature: per-member favorites and private playlists (Discord ID, track IDs and playlist names, kept until removed, the member leaves, or deletion); a server's recent plays (the last 200, never longer than 90 days, with who asked for each) shown to that server's members and clearable by its staff; the requester's name shown on the "now playing" card and queue without notifying anyone; a server-wide autoplay setting that can play similar songs from our own catalogue (no member data) or Community Radio, which shuffles favorites of members present and not deafened (members control it by removing favorites or clearing their list); naming in Community Radio picks only when the member opts in; a voice-channel check of who is present and deafened used only in the moment and never stored; no voice listening or recording; song search that stays inside TWO; NNTune image links loaded by Discord's media proxy; and a retained scrambled per-server code and deletion time that stops deleted music data coming back. The live queue is still gone after each session. It clarifies that the bot joins voice channels only to play music. No other collection, retention period or deletion category changes.

Version 16 adds first-party `__Host-two_guest_games_` cookies, one for each game edition you save in this browser. You can save editions whether you are signed in or not. Each cookie lasts 365 days from the day you save that edition. When you are signed in, you can choose which games to copy to your account wishlist. The cookie holds no personal details and adds no tracking or third-party tags. Version 16 also describes account game lists where enabled: the wishlist, ignore list and saved store editions a signed-in member can keep, that only the member can see them, how wishlists count toward the community "most wanted" and "trending" rankings without names or IDs, and when each is deleted, including deletion of wishlist entries, saved editions and price alerts after 12 months without sign-in where that clean-up is on. It also states that, where the 12-month clean-up is on, a confirmed alert email address is deleted after 12 months without sign-in. An older record without reliable sign-in history may need a full 12 months from the start of reliable recording before the inactivity clean-up applies to it, even if that means keeping it longer. It adds a last sign-in date, one per person, which, once we begin recording it, is saved at every sign-in and kept until your data is deleted on request, used only for the 12-month clean-up. It also describes two records our Discord bot keeps with no scheduled expiry: the optional welcome record, which with the updated welcome stays after you leave if you skipped the welcome, and, once level role choices are available, your level reward role choice. `/privacy opt-out` clears the welcome record, and `/privacy delete` deletes both.
