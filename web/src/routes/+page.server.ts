import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { dbFor } from "../../../src/admin/db";
import { livePage } from "../../../src/discord-live/reader";
import { voiceView } from "../../../src/discord-live/view";
import { getMemberHomeRsvps } from "../../../src/events/member-home-rsvps";
import {
  FALLBACK_RANKS,
  HOME_JOIN_RESULT_COPY,
  HOME_NOTICES,
  JOIN_INTRO,
  applyHomeResponsePolicy,
  homeSessionFor,
} from "../../../src/home-copy";
import { inviteDestination } from "../../../src/invite";
import { JOIN_RESULT_COOKIE } from "../../../src/return-journey";

export const csr = false;

export const load: PageServerLoad = async ({ url, request, locals, cookies, setHeaders }) => {
  const session = homeSessionFor(locals);
  if (!locals.homePanels) throw new Error("Home panels were not prepared");
  const { counts, countsSnapshot, homeUpcoming, featured, live } = locals.homePanels;
  const voice = await voiceView(
    live,
    session?.member === true,
    () => dbFor({ env }),
    undefined,
    env,
  );
  const eventKeys = homeUpcoming.items.flatMap((event) =>
    event.source === "canonical" ? [event.eventKey] : [],
  );
  let memberRsvps: Array<{ eventKey: string; status: string; syncedToDiscordAt: Date | null }> = [];
  if (session?.member && eventKeys.length > 0) {
    const db = await dbFor({ env });
    if (!db) throw new Error("Home RSVP database unavailable");
    const answers = await getMemberHomeRsvps(db, session.userId, eventKeys);
    memberRsvps = Array.from(answers, ([eventKey, answer]) => ({ eventKey, ...answer }));
  }
  const { sessionUnavailable, notice, joinResult } = applyHomeResponsePolicy({
    locals,
    noticeRaw: url.searchParams.get("n"),
    method: request.method,
    cookieName: JOIN_RESULT_COOKIE,
    cookies,
    setHeaders,
  });
  return {
    nowMs: Date.now(),
    session,
    sessionUnavailable,
    notice,
    joinResult,
    inviteUrl: inviteDestination(env.DISCORD_INVITE_URL),
    appUrl: env.APP_URL,
    counts,
    countsSnapshot,
    live: livePage(live),
    voice,
    upcomingEvents: session?.member
      ? homeUpcoming.items
      : homeUpcoming.items.map((event) =>
          event.source === "canonical" ? { ...event, organizer_name: null } : event,
        ),
    memberRsvps,
    eventsUnavailable: homeUpcoming.unavailable,
    featured,
    imageHosts: env.FEATURED_IMAGE_HOSTS,
    homeCopy: { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO },
  };
};
