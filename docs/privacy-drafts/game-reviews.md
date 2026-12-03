# Draft: privacy policy text for member game reviews

Status: **draft, not in force.** This text discloses opt-in member game ratings
and reviews on `/games/<slug>`. Nothing here is served. `GAME_REVIEWS_ENABLED`
stays off until the Privacy & Legal Officer (or the owner, where they route it)
approves the text and it ships in a served policy version.

How to fold it in: copy each block below into the named section of the next
policy file. If Version 13 (price alerts) ships first, this becomes Version 14:
copy `content/privacy-policy-v13.md` to `content/privacy-policy-v14.md`, apply
these blocks, and add the Version 14 note. If the approver prefers one release,
apply the blocks to Version 13 and merge the two version notes. Either way,
repoint `POLICY_FILE` and `POLICY_VERSION` in `src/privacy.ts` and regenerate
`src/privacy-content.ts` in that release PR, not in this one.

`test/privacy-game-reviews-draft.test.ts` pins each number in this text to
the code, so a code change that makes the text wrong fails CI.

## 1. What we store — add after "Alert email address (optional)"

```md
- **Game ratings and reviews (optional)** — where enabled, a signed-in member
  of our server can rate a game in our catalog from 1 to 5 and add an optional
  written review of up to 2,000 characters, after ticking a box agreeing to
  publish it. For each review we store your member ID, the game, your rating,
  your text, its moderation status (waiting, published or hidden), and when you
  wrote it and when it last changed. You can have one review per game. If you
  report another member's review, we store your member ID, the review and one
  fixed reason (spam, abuse, spoiler or other) — never any text of your own.
```

## 2. How we use it — add after "Price alerts you ask for"

```md
- **Game reviews you publish** — showing published reviews on the game's page,
  working out the game's average member rating, and letting moderators check
  new and reported reviews before or after they appear.
```

## 3. Who can see it — add after the paragraph on the access log and edit history

```md
Game reviews are published without your name. Every new or changed review
waits for a moderator before it appears. Once a moderator approves it, anyone
who opens the game's page, signed in or not, can see its rating, its text and
the date you wrote it — never your name, Discord ID or profile. Anything you
write in the text itself is published as you wrote it. A game's average member
rating appears only once at least 3 reviews are published, and only published
reviews count. You can see your own review and whether it is waiting,
published or hidden. Moderators see the rating, the text, its status, the game
and how many reports of each reason it has. Their review queue does not show
who wrote a review or who reported it, but every look at the queue is written
down in the access log, naming whose reviews and reports were read. A review is
never hidden by reports alone; a moderator decides. Each decision is kept in
the moderator edit history: which moderator decided, on which review, the
status before and after, and how many reports it cleared — not who wrote it.
```

## 4. Deletion — two edits

In the "Ask anytime to be removed" list, add game reviews and review reports:

```md
and join attempts, along with any linked Steam or external account data, price
alerts, your alert email address, game reviews and reports you made on reviews,
and website preferences.
```

Add after the "Ask anytime to be removed" paragraph:

```md
A game review has no time limit. It stays, whatever its status, until you
delete it on the game's page, your rows are deleted, or the game's entry is
deleted from our catalog. Deleting a review removes it and every report on it at once. A report
stays until a moderator decides on that review, the review is deleted, or your
rows are deleted. A moderator's decision on a review is part of the moderator
edit history and is kept 3 years, but it names only the review, not who wrote
it.
```

In the self-service list ("on the website, you can …"), add:

```md
delete your game reviews,
```

## 5. Changes to this policy — version note

```md
Version 14 adds optional game ratings and reviews: what each review and report
stores, that reviews are published without your name only after a moderator
approves them, who sees reviews, reports and moderation decisions, how the
average rating is worked out, and when reviews and reports are deleted.
```

## Code each claim rests on

| Claim | Source |
| --- | --- |
| Rating 1–5, text up to 2,000 characters, consent box required | `parseReviewInput` in `src/games/reviews.ts`; `drizzle/1049_game-reviews.sql` |
| Only current server members write; anyone reads published reviews | `src/games/review-handler.ts` (`session.member`) |
| Stored columns; one review per member per game | `game_reviews` in `drizzle/1049_game-reviews.sql` (`game_reviews_member_game`) |
| Reports: one per member per review, fixed reason, no text | `game_review_reports` in `drizzle/1049_game-reviews.sql`; `REVIEW_REPORT_REASONS` |
| Every write waits for moderation again | `gameReviewStore.save` sets `status = 'pending'` |
| Public read has no author | `gameReviewStore.publicReviews` selects id, rating, body, createdAt |
| Average from published reviews, at least 3 | `MIN_REVIEWS_FOR_SCORE` and the `visible` filter in `publicReviews` |
| Queue omits author and reporters; access log names them | `src/admin/kit-game-reviews.ts`; `moderationQueue` through `keyedMemberRead` |
| Reports never hide a review by themselves | `gameReviewStore.report` |
| Decision record: moderator, review, status, report count | `setStatus` audit (`admin.game-reviews.decide`) |
| Deletion, catalog removal and erasure cascade | `ON DELETE cascade` in `drizzle/1049_game-reviews.sql`; [retention ledger](../retention-ledger.md) |
| Review writes are counted against your IP address like other form posts (no new disclosure) | `game-reviews` bucket, `web/src/lib/server/game-reviews.ts`; `throttleGuard` in `src/throttle.ts` |
