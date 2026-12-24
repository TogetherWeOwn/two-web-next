import { env, waitUntil } from "cloudflare:workers";
import { liveWidget } from "../../../../src/discord-live/join";
import { livePage, readLive } from "../../../../src/discord-live/reader";
import { discordWidgetHealth, toPublicWidgetSnapshot } from "../../../../src/discord-widget";
import { HOME_JOIN_RESULT_COPY, JOIN_INTRO } from "../../../../src/home-copy";
import { inviteDestination } from "../../../../src/invite";
import { loginUrl } from "../../../../src/islands/contracts";
import { applyJoinPageResponsePolicy, parseJoinNotice } from "../../../../src/join/kit-page";
import { safeNext, sanitizeSource } from "../../../../src/join/service";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ url, request, cookies, setHeaders }) => {
  const live = await readLive(env, null);
  const widgetUrl = discordWidgetHealth.url(env.DISCORD_GUILD_ID, (work) => waitUntil(work));
  const widgetSnapshot = discordWidgetHealth.snapshot(env.DISCORD_GUILD_ID);
  const next = safeNext(url.searchParams.get("next"));
  const source = sanitizeSource(url.searchParams.get("source"));
  const notice = parseJoinNotice(url.searchParams.get("notice"));
  const { joinResult } = await applyJoinPageResponsePolicy({
    request,
    sessionSecret: env.SESSION_SECRET,
    snapshot: widgetSnapshot,
    live: live !== null,
    cookies,
    setHeaders,
  });
  const presence = liveWidget(live) ?? {
    widgetSnapshot: toPublicWidgetSnapshot(widgetSnapshot),
    widgetStale: widgetSnapshot?.stale ?? false,
  };
  // Projected before returning: Kit serializes load data into __data.json
  // for anonymous clients even with csr=false, so member usernames and
  // statuses never ride the snapshot (privacy policy v2). Freshness travels
  // separately to keep the four-field projection intact.
  return {
    inviteUrl: inviteDestination(env.DISCORD_INVITE_URL),
    joinCopy: { HOME_JOIN_RESULT_COPY, JOIN_INTRO },
    widgetUrl,
    ...presence,
    live: livePage(live),
    oneClickHref:
      next && source
        ? `/join/discord?next=${encodeURIComponent(next)}&source=${encodeURIComponent(source)}`
        : next
          ? `/join/discord?next=${encodeURIComponent(next)}`
          : source
            ? `/join/discord?source=${encodeURIComponent(source)}`
            : "/join/discord",
    signInHref: loginUrl(next),
    appUrl: env.APP_URL,
    joinResult,
    notice,
  };
};
