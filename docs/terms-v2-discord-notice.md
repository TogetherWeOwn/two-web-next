# Terms of Use Version 2 Discord notice

Use the [Version 2 publication source](../content/terms-of-use-v2.md). Replace
`{effective date}` in the source and `YYYY-MM-DD` below with the same UTC date.
Choose an effective date that gives members at least 14 full days from the
actual Discord notice, as required by section 12 of the current Terms. If the
Terms take effect at 00:00 UTC, allow for the time of day the notice is posted.
Make the dated upcoming Terms readable on togetherweown.com before posting the
notice. Replace `VERSION_2_LINK` with that page's URL. Record the Discord
message link and UTC posting time for publication.

Render the dated source in both formats with `renderTerms` in
[`src/ai-friendly/terms.ts`](../src/ai-friendly/terms.ts). The effective date in
the [rendering test](../test/terms-render.test.ts) is a preview fixture.
When switching the public pages to Version 2, use the version line from the
source in both formats and remove the separate effective-date line beneath the
HTML title. Enable game reviews only after Version 2 takes effect.

The licence wording comes from the [Privacy & Legal approval in #3283](https://github.com/TogetherWeOwn/two-web-next/pull/3283#issuecomment-7400546652).

## Copy for Discord

```markdown
**Together We Own Terms of Use update**

Version 2 of our Terms of Use takes effect on **YYYY-MM-DD**. Section 4 explains the licence for content you post. We're adding this paragraph to that section:

For game ratings and reviews, that licence is narrower: it lets TWO Gaming LLC show your rating and review on TWO's own website, without your name, for as long as you keep it there. We do not sell your reviews, license them to others or use them in advertising, and the licence ends when you delete the review.

Read the updated Terms: VERSION_2_LINK

Questions? Open a private support ticket in our Discord server or message a moderator.
```
