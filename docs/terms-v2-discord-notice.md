# Terms Version 2 Discord notice

Publisher handoff for the [complete Terms Version 2 source](../content/terms-of-use-v2.md). The licence in section 4 comes from the [Privacy & Legal approval in #3283](https://github.com/TogetherWeOwn/two-web-next/pull/3283#issuecomment-7400546652).

Post the notice at least 14 full days before Version 2 takes effect, as required by section 12. Use the actual Discord posting date in UTC for `NOTICE_DATE_UTC`. Choose an `EFFECTIVE_DATE_UTC` whose start in UTC is at least 14 days after the actual posting time. If posting slips, update both dates before posting. Keep the current terms accessible through the transition and check that the link in the notice opens the full Version 2 text when the notice goes out.

Render the source with `renderTerms(source, effectiveDateUtc)` from `src/ai-friendly/terms.ts`. Use the fixture date `2099-01-15` for previews. For publication, pass the effective date announced in Discord and verify that `/terms` and `/terms.md` both display `Version 2 — Effective YYYY-MM-DD` with that date. Keep reviews off through the notice period and follow the [review rollout runbook](runbook.md#enable-game-reviews-on-the-catalog) before enabling them.

## Copy for Discord

> **Terms of Use update for optional game reviews**
>
> Version 2 of the Together We Own Terms of Use takes effect on **EFFECTIVE_DATE_UTC (UTC)**. We’re adding a narrower licence for optional game ratings and reviews. You keep ownership of what you write. If you choose to post a rating or review, TWO Gaming LLC can show it on the Together We Own website without your name. We won’t sell your review, license it to others or use it in advertising. The licence ends when you delete your review.
>
> Read Version 2 at <https://togetherweown.com/terms>. If you have questions, open a private support ticket in this Discord server.
>
> Notice posted NOTICE_DATE_UTC (UTC).
