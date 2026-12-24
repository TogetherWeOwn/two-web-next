import type { FC } from "hono/jsx";
import { JOIN_NOTICE } from "./join-notice";

/** Hono twin of web/src/lib/JoinNotice.svelte. Only the join page uses it. */
export const JoinNotice: FC = () => (
  <p data-join-notice>
    {JOIN_NOTICE.lead}
    <a href={JOIN_NOTICE.terms.href}>{JOIN_NOTICE.terms.label}</a>
    {JOIN_NOTICE.and}
    <a href={JOIN_NOTICE.privacy.href}>{JOIN_NOTICE.privacy.label}</a>
    {JOIN_NOTICE.end}
  </p>
);
