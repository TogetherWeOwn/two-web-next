# Draft: privacy policy text for member game reviews

Status: **draft, not in force.** This text discloses opt-in member game ratings
and reviews on `/games/<slug>`. Nothing here is served. `GAME_REVIEWS_ENABLED`
stays off until the Privacy & Legal Officer approves this text and the Terms
clause below, and both ship in served versions. A change that keeps reviews
after account deletion, shows them with a Discord ID, sells or passes them on,
keeps them longer than the limits below, or sends them to an outside AI that
trains on them needs the owner instead.

How to fold it in: copy each block below into the named section of the next
policy file. If Version 13 (price alerts) ships first, this becomes Version 14:
copy `content/privacy-policy-v13.md` to `content/privacy-policy-v14.md`, apply
these blocks, and add the Version 14 note. If the approver prefers one release,
apply the blocks to Version 13 and merge the two version notes. Either way,
repoint `POLICY_FILE` and `POLICY_VERSION` in `src/privacy.ts` and regenerate
`src/privacy-content.ts` in that release PR, not in this one.

`test/privacy-game-reviews-draft.test.ts` pins the rating range, text cap,
consent, report reasons, score threshold, public feed size and each deletion
cascade to the code. The other claims rest on the sources in the table at the end.

## 1. What we store — add after "Alert email address (optional)"

```md
- **Game ratings and reviews (optional)** — where enabled, a signed-in member
  of our server can rate a game in our catalog from 1 to 5 and add an optional
  written review of up to 2,000 characters, after ticking a box agreeing to
  publish it. For each review we store your member ID, the game, your rating,
  your text, its moderation status (waiting, published or hidden), and when you
  wrote it and when it last changed. You can have one review per game. As a
  signed-in member of our server you can report another member's published
  review; you can have one active report per review. For a report we store your member ID, the review, one fixed
  reason (spam, abuse, spoiler or other) and when you made it — never any text
  of your own.
```

## 2. How we use it — add after "Price alerts you ask for"

```md
- **Game reviews you publish** — showing published reviews on the game's page,
  working out the game's average member rating, and letting moderators check
  new and reported reviews before or after they appear.
```

## 3. Who can see it — two edits

In the first paragraph, replace "show strictly community-level counts and
catalog or deal details —" with:

```md
show strictly community-level counts and catalog or deal details, plus, on a
game's page, member reviews a moderator has approved (described below) —
```

Add after the paragraph on the access log and edit history:

```md
Game reviews are published without your name. Every new or changed review
waits for a moderator before it appears. Once a moderator approves it, anyone,
signed in or not, can see the newest 20 approved reviews of a game, both on the
game's page and at that game's public review address on our site
(`/game-reviews/<game>`), which returns the same reviews and average. For each
review, the page shows its rating, its text and the date you first wrote it;
the page's code and the public review address also carry the exact time you
first wrote it and the review's unique ID, which the site uses to tell reviews
apart and to receive reports. Neither ever shows your name, Discord ID or
profile. We store and publish your text as you wrote it, without leading
or trailing spaces, so anything that identifies you in the text is public. Once
at least 3 reviews of a game are published, the page also shows their average
rating and how many there are; only published reviews count. You can see your
own review and whether it is waiting, published or hidden. Moderators work from
a review queue of up to 50 reviews that are waiting or have been reported. For
each they see the review's number, rating, text, status and game, when it
last changed, and how many reports of each reason it has. A review leaves the queue once a moderator decides on it. The queue
does not show who wrote a review or who reported it, but each look that reads
other members' reviews or reports is written down in the access log, naming
whose reviews and reports were read. A review is
never hidden by reports alone; a moderator decides. Each decision is kept in
the moderator edit history: which moderator decided, on which review, the
status before and after, and how many reports it cleared — not who wrote it.
No automated or AI tool screens, scores or ranks reviews: a moderator makes
every decision. We do not sell reviews or reports, pass them to anyone else, or
supply them to train any outside AI. Apart from the game's page and its public
review address, they are not part of any data feed we offer.
```

## 4. Deletion — three edits

In the "Ask anytime to be removed" list, add game reviews and review reports:

```md
and join attempts, along with any linked Steam or external account data, price
alerts, your alert email address, game reviews and reports you made on reviews,
and website preferences.
```

Add after the "Ask anytime to be removed" paragraph:

```md
You can delete your review at any time, whatever its status, and deleting it
removes every report on it at once. While you are a member of our server and
the game's page is up, you can do it yourself on that page; otherwise, ask a
moderator or open a private support ticket and we will delete that review
alone, even if you have left our server. Deleting your account or asking us to
erase your data also deletes all your reviews and every report you made. If a
game is taken off the site, its reviews stop showing but stay stored until
deleted as described here. A published or waiting review stays until you delete it, your rows are deleted, or the game's
entry is deleted from our catalog. A review a moderator has hidden is deleted
3 years after it was hidden, unless you delete or change it sooner (a changed
review waits for a moderator again). A report is deleted when a moderator
decides on that review, when the review is deleted, when your rows are
deleted, or 3 years after you made it, whichever comes first. A moderator's decision on a review is part of the
moderator edit history and is kept 3 years, but it names only the review, not
who wrote it. Published reviews are public, so search engines or other sites
may already have copied the text before you deleted it; we cannot remove those
copies.
```

In the self-service list ("on the website, you can …"), add:

```md
delete your game reviews,
```

## 5. What we store — extend "Rate-limit counters"

Replace "sign-ins, sign-outs and form posts are counted against your IP
address" with:

```md
sign-ins, sign-outs, form posts and game review actions (saving, deleting or
reporting a review, and moderator decisions) are counted against your IP
address
```

## 6. Changes to this policy — version note

```md
Version 14 adds optional game ratings and reviews: what each review and report
stores, that reviews are published without your name only after a moderator
approves them, who sees reviews, reports and moderation decisions, how the
average rating is worked out, and when reviews and reports are deleted.
```

## 7. Terms of Use — add to "4. Your content"

Insert immediately after the general licence sentence (the one ending "for as
long as it stays on the Service."). It governs game ratings and reviews in place
of that general licence:

```md
For game ratings and reviews, that licence is narrower: it lets TWO Gaming LLC
show your rating and review on TWO's own website, without your name, for as
long as you keep it there. We do not sell your reviews, license them to others
or use them in advertising, and the licence ends when you delete the review.
```

## Required before flag-on

- Section 4 promises to delete one review on request, including for a former
  member or a delisted game. Today a current member can delete their own review
  on the page or through the signed-in `DELETE /game-reviews/<game>` call (which
  also works for a delisted game whose catalog entry remains); everyone else,
  including former members, has only whole-account erasure. A
  moderator tool or a written, tested support runbook that deletes one review
  must exist first.
- The review form's consent box says "publish this rating and review on this
  page". Align it with section 3, which also names the public review address.

- Moderator decisions on reviews are written to `activity_log`, which the
  retention ledger keeps indefinitely and member erasure does not touch.
  Version 13 already promises a 3-year limit for the moderator edit history,
  and this draft relies on it. The cleanup job below must also delete
  `admin.game-reviews.decide` rows over 3 years old, or the wider
  `activity_log` mismatch with Version 13 must be resolved first.
- The access log's 2-year cutoff applies only once `V12_EFFECTIVE_AT` is set;
  confirm it on the release candidate before flag-on.

- The 3-year limit for hidden reviews and for undecided reports in section 4
  is not enforced in code yet. A dormant cleanup job must delete `hidden`
  reviews whose `updated_at` is over 3 years old and reports whose
  `created_at` is over 3 years old before `GAME_REVIEWS_ENABLED` is turned
  on, and the retention ledger must record it.
- Reviews are published without the author's name today. Showing display names
  needs a code change and a matching edit to sections 3 and 6.

## Code each claim rests on

| Claim | Source |
| --- | --- |
| Rating 1–5, text up to 2,000 characters, consent box required | `parseReviewInput` in `src/games/reviews.ts`; `drizzle/1049_game-reviews.sql` |
| Only current server members write; anyone reads published reviews | `src/games/review-handler.ts` (`session.member`) |
| Stored columns; one review per member per game | `game_reviews` in `drizzle/1049_game-reviews.sql` (`game_reviews_member_game`) |
| Reports: one per member per review, fixed reason, no text | `game_review_reports` in `drizzle/1049_game-reviews.sql`; `REVIEW_REPORT_REASONS` |
| Every write waits for moderation again | `gameReviewStore.save` sets `status = 'pending'` |
| Public read has no author | `gameReviewStore.publicReviews` selects id, rating, body, createdAt |
| Public feed: newest 20 approved, id, rating, text, first-written date | `PUBLIC_REVIEWS_LIMIT` and `publicReviews` in `src/games/reviews.ts` |
| Average from published reviews, at least 3 | `MIN_REVIEWS_FOR_SCORE` and the `visible` filter in `publicReviews` |
| Queue omits author and reporters; access log names them | `src/admin/kit-game-reviews.ts`; `moderationQueue` through `keyedMemberRead` |
| Reports never hide a review by themselves | `gameReviewStore.report` |
| No automated or AI screening; no sale or sharing; the only feed is the public `GET /game-reviews/<game>` address | No classifier call in `src/games/`; no review read outside the review routes |
| Decision record: moderator, review, status, report count | `setStatus` audit (`admin.game-reviews.decide`) |
| Hidden reviews, undecided reports and decision rows deleted after 3 years | **Not yet enforced**: see Required before flag-on |
| Deletion, catalog removal and erasure cascade | `ON DELETE cascade` in `drizzle/1049_game-reviews.sql`; [retention ledger](../retention-ledger.md) |
| Review saves, deletions, reports and moderator decisions are counted against your IP address | `game-reviews` bucket, `web/src/lib/server/game-reviews.ts`; `admin-write` bucket, `src/admin/kit-game-reviews.ts`; `throttleGuard` in `src/throttle.ts` |
