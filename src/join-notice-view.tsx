import type { FC } from "hono/jsx";
import { JOIN_NOTICE } from "./join-notice";

/** Hono twin of web/src/lib/JoinNotice.svelte. Place it directly before the action, never inside it. */
export const JoinNotice: FC = () => (
  <p class="join-notice" data-join-notice>
    {JOIN_NOTICE.lead}
    <a href={JOIN_NOTICE.terms.href}>{JOIN_NOTICE.terms.label}</a>
    {JOIN_NOTICE.and}
    <a href={JOIN_NOTICE.privacy.href}>{JOIN_NOTICE.privacy.label}</a>
    {JOIN_NOTICE.end}
  </p>
);

export const JoinNoticeBar: FC = () => (
  <aside class="join-notice-bar" aria-label="Join notice">
    <JoinNotice />
  </aside>
);
