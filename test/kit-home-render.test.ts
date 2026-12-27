import { parse } from "parse5";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FALLBACK_RANKS, HOME_JOIN_RESULT_COPY, HOME_NOTICES, JOIN_INTRO } from "../src/home-copy";
import { allowedRoom, homeVoiceFixture } from "./fixtures/kit-home-voice";
import { htmlText } from "./helpers/html-text";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

let renderPage: RenderPage;
let cleanup: (() => void) | undefined;

const heroPills = (html: string) =>
  Array.from(html.matchAll(/<p class="strap\b[^>]*>([\s\S]*?)<\/p>/g), ([, pill]) =>
    htmlText(pill!),
  );

/** The update is a flex box. Each of these wraps as a column of its own. */
const updateColumns = (html: string, className: "strap" | "freshness") =>
  elements(parse(html))
    .filter((el) => attr(el, "class")?.split(/\s+/).includes(className))
    .flatMap((update) => update.childNodes)
    .map(textOf)
    .filter((text) => text.trim());

const INVITE_URL = "https://discord.gg/invite";
const APP_URL = "https://example.test";
const NOW_MS = Date.UTC(2030, 6, 19, 12);
const JSON_LD_BLOCK =
  /<script type="application\/ld\+json" data-testid="([^"]+)">([\s\S]*?)<\/script>/g;

function baseData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nowMs: NOW_MS,
    session: null,
    sessionUnavailable: false,
    notice: null,
    joinResult: null,
    inviteUrl: INVITE_URL,
    appUrl: APP_URL,
    counts: { memberCount: 42, onlineCount: 7, ranks: [] },
    countsSnapshot: {
      memberCount: 42,
      onlineCount: 7,
      observedAt: "2026-09-30T12:00:00.000Z",
      stale: false,
    },
    upcomingEvents: [],
    eventsUnavailable: false,
    featured: [],
    imageHosts: "",
    homeCopy: { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO },
    ...overrides,
  };
}

const memberSession = {
  userId: "member-1",
  username: "Member",
  avatar: null,
  member: true,
  moderator: false,
};

const nonMemberSession = {
  ...memberSession,
  userId: "player-1",
  username: "Player",
  member: false,
};

beforeAll(async () => {
  ({ renderPage, cleanup } = await createKitSsrRenderer("web/src/routes/+page.svelte"));
}, 60000);

afterAll(() => {
  cleanup?.();
});

describe("Kit home SSR render: live voice", () => {
  it("loads the live script only while live data is on, and says when it is down", () => {
    const down = "Voice numbers are not available right now.";
    const off = renderPage(baseData({ live: null }));
    expect(off).not.toMatch(/\/islands\/live\.js|data-live-rev/);
    expect(off).not.toContain(down);
    const on = renderPage(
      baseData({ live: { rev: "r1", ageMs: null }, voice: homeVoiceFixture("absent") }),
    );
    expect(on).toContain('<script src="/islands/live.js" defer></script>');
    expect(on).toContain('data-live-rev="r1"');
    expect(on).toContain(down);
    // Every part the script updates needs its own name.
    const parts = Array.from(on.matchAll(/data-live="([^"]+)"/g), ([, name]) => name);
    expect(parts.sort()).toEqual(["home-events", "home-hero", "home-ladder", "home-week"]);
  });

  it("keeps the shipped hero for suppressed or wrongly scoped voice data", () => {
    const data = baseData({ upcomingEvents: [fullnessEvent({ title: "Friday Raid" })] });
    const baseline = renderPage(data);
    expect(baseline).toContain("Next game night: <em>Friday Raid</em>");
    expect(baseline).not.toMatch(/In voice now|Voice rooms|Pull me in/);
    for (const state of ["belowFloor", "member"] as const)
      expect(renderPage({ ...data, voice: homeVoiceFixture(state) })).toBe(baseline);
    const outage = { ...data, sessionUnavailable: true };
    expect(renderPage({ ...outage, voice: homeVoiceFixture("guest") })).toBe(renderPage(outage));
  });

  it("renders only the total for a guest and keeps the join destination", () => {
    const html = renderPage(baseData({ voice: homeVoiceFixture("guest") }));
    expect(html).toContain("5 of us are in voice right now.");
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('href="/join" data-testid="join"');
    expect(html).not.toContain(allowedRoom);
    expect(heroPills(html)).toEqual(["A close-knit gaming clan / mostly evenings / 18+"]);
    expect(htmlText(html)).toContain("From our Discord · Updated 12 s ago");
  });

  it("shows a member the rooms beside their RSVP and keeps raw IDs out of the page", () => {
    const event = fullnessEvent({ title: "Friday Raid" });
    const html = renderPage(
      baseData({
        session: memberSession,
        upcomingEvents: [event],
        memberRsvps: [{ eventKey: event.eventKey, status: "going" }],
        voice: homeVoiceFixture("member"),
      }),
    );
    const heading = html.match(/<h1\b[^>]*>(.*?)<\/h1>/)?.[1];
    expect(heading).toContain("3 in voice rooms you can see.");
    expect(heading).toContain("Friday Raid is at Sat 20 Jul, 20:00 (Europe/London).");
    expect(html).toContain(allowedRoom);
    expect(html).toContain("Mika");
    expect(html).toContain("Your RSVP");
    expect(html).toContain(`href="${INVITE_URL}">Open Discord`);
    expect(html).not.toMatch(/100000000000001|channelId/);
    expect(heroPills(html)).toEqual(["From our Discord · Updated 12 s ago"]);
    expect(html.match(/From our Discord/g)).toHaveLength(1);
  });

  it("distinguishes observed quiet rooms from frozen activity without a move control", () => {
    const data = baseData({ session: memberSession });
    const quiet = renderPage({ ...data, voice: homeVoiceFixture("quiet") });
    expect(quiet).toContain("It's quiet in the rooms you can see.");
    const frozen = renderPage({ ...data, voice: homeVoiceFixture("frozen") });
    expect(frozen).toContain('Last synced <span data-live-age-text="">3 min</span> ago');
    expect(frozen).toContain("Live numbers are catching up.");
    expect(frozen).not.toMatch(/In voice now|Pull me in/);
    expect(heroPills(frozen)).toEqual(["From our Discord · Last synced 3 min ago"]);
    expect(heroPills(renderPage(data))).toEqual([
      "A close-knit gaming clan / mostly evenings / 18+",
    ]);
  });

  it.each(["member", "frozen"] as const)("wraps the %s update as one sentence", (state) => {
    const html = renderPage(baseData({ session: memberSession, voice: homeVoiceFixture(state) }));
    expect(updateColumns(html, "strap")).toEqual(heroPills(html));
  });

  it.each([
    ["Updated 12 s", {}],
    ["Last synced 3 min", { ageMs: 185_000, freshness: "frozen" }],
  ])("wraps a visitor's %s update as one sentence", (text, age) => {
    const voice = homeVoiceFixture("guest");
    const html = renderPage(
      baseData({ voice: { ...voice, snapshot: { ...voice.snapshot, ...age } } }),
    );
    expect(updateColumns(html, "freshness")).toEqual([`From our Discord · ${text} ago`]);
  });
});

describe("Kit home SSR render: session-aware header and hero", () => {
  it("keeps the hero truthful without voice or personal RSVP data", () => {
    for (const session of [null, memberSession]) {
      const html = renderPage(baseData({ session }));
      const hero = html.split('<section class="hero')[1]!.split("</section>")[0]!;
      expect(hero).toContain('id="home-heading"');
      expect(hero).toContain("The lobby is <em>open</em>.");
      expect(hero).toContain('data-testid="member-count"');
      expect(hero).not.toContain("In voice now");
      expect(hero).not.toContain("Pull me into");
      expect(hero).not.toContain("You're in for");
    }
  });

  it.each([false, true])(
    "shows zero online without inferring voice activity (stale=%s)",
    (stale) => {
      const html = renderPage(
        baseData({
          countsSnapshot: {
            memberCount: 42,
            onlineCount: 0,
            observedAt: "2026-09-30T12:00:00.001Z",
            stale,
          },
          upcomingEvents: [fullnessEvent({ title: "Synthetic game night" })],
        }),
      );
      expect(html).toContain("Synthetic game night");
      expect(html).toContain("0</strong> online");
      expect(html).not.toContain("It's quiet right now");
      expect(html).not.toContain("evenings are busiest");
      expect(html).not.toContain("In voice now");
      if (stale) {
        expect(html).toContain('data-stale="true"');
        expect(html).toContain(
          'Last seen <time datetime="2026-09-30T12:00:00.001Z">Wed 30 Sep, 12:00 UTC</time>',
        );
      } else {
        expect(html).not.toContain("Last seen");
      }
    },
  );

  it("renders the guest header with the Discord join entry point", () => {
    const html = renderPage(baseData());
    expect(html).toContain('data-testid="signin"');
    expect(html).toContain('data-testid="join"');
    expect(html).not.toContain('data-testid="join-result"');
    expect(html).not.toContain('data-testid="notice"');
  });

  it("renders Home landmarks and preserves the restored-write and sign-in recovery", () => {
    const html = renderPage(baseData({ restoredWrite: true, notice: "signin_failed" }));
    expect(html.match(/<header\b/g)).toHaveLength(1);
    expect(html).toMatch(/<footer class="ember-foot\b[^>]*>[\s\S]*?<nav aria-label="Footer"/);
    expect(html).toContain('href="/auth/discord" data-testid="notice-retry"');
    expect(html).toContain("Your earlier changes were not saved.");
    expect(html).toMatch(/data-testid="auth-error"[\s\S]*?id="home-heading"/);
    expect(html).toContain('<meta name="description"');
  });
  it("does not render attendee names from an event fixture for a guest", () => {
    const event = fullnessEvent({
      title: "Public game night",
      organizer_name: "SyntheticHostName",
      attendees: [{ username: "SyntheticPrivateName" }],
    });
    const html = renderPage(baseData({ upcomingEvents: [event] }));
    expect(html).toContain("Next game night: <em>Public game night</em>");
    expect(html).toContain("1 of 4 going");
    expect(html).not.toContain("SyntheticPrivateName");
    expect(html).not.toContain("SyntheticHostName");
  });

  it("offers members the invite URL and no join entry point", () => {
    const html = renderPage(baseData({ session: memberSession }));
    expect(html).toContain(
      `<a id="discord-heading" class="btn" href="${INVITE_URL}">Open Discord</a>`,
    );
    expect(html.match(/id="discord-heading"/g)).toHaveLength(1);
    expect(html).not.toContain('data-testid="join"');
  });

  it("renders the Discord join entry point for a signed-in non-member", () => {
    const html = renderPage(baseData({ session: nonMemberSession }));
    expect(html).toContain('data-testid="join"');
    expect(html).not.toContain(`href="${INVITE_URL}">Open Discord</a>`);
  });

  it("offers the invite-link hero during a session outage, even with live events", () => {
    const html = renderPage(baseData({ sessionUnavailable: true, eventsUnavailable: false }));
    expect(html).toContain('data-testid="discord-join">Join with an invite link</a>');
    expect(html).toContain('<h3 id="discord-heading">In the Discord</h3>');
    expect(html.match(/id="discord-heading"/g)).toHaveLength(1);
  });
});

describe("Kit home SSR render: guest intro", () => {
  it.each([null, nonMemberSession])("renders sourced copy and links for %j", (session) => {
    const html = renderPage(baseData({ session }));
    const intro = html
      .split('<section class="highlights"')[1]!
      .split('<section class="week-band"')[0]!;
    expect(intro).toContain('aria-labelledby="community-heading" data-testid="home-guest-intro"');
    expect(intro).toContain('id="community-heading">What happens here.</h2>');
    expect(intro).toContain('<p class="hl-cadence">18+</p>');
    expect(intro).toContain(
      "We've played together since the forum days. These days, you'll find us in voice, mostly in the evenings.",
    );
    expect(Array.from(intro.matchAll(/<li>.*?<h3>(.*?)<\/h3>/gs), ([, title]) => title)).toEqual([
      "Grown-ups, mostly evenings",
      "Turn up, say hello",
      "No tryout, no skill bar",
      "XP for hanging out",
    ]);
    expect(intro).toContain('<h3 id="discord-heading">In the Discord</h3>');
    expect(html.match(/id="discord-heading"/g)).toHaveLength(1);
    expect(intro).toContain('href="/join#join-heading" data-testid="home-widget-link"');
    for (const unsupported of ["Raid Night", "Grand Prix", "resets each month", "public log"]) {
      expect(html).not.toContain(unsupported);
    }
    for (const overrides of [{ eventsUnavailable: true }, { upcomingEvents: [fullnessEvent()] }]) {
      expect(renderPage(baseData({ session, ...overrides }))).toContain(intro);
    }
  });

  it("replaces member onboarding and the aggregate ladder without removing the community anchor", () => {
    const html = renderPage(baseData({ session: memberSession }));
    expect(html).not.toContain('data-testid="home-guest-intro"');
    expect(html).not.toContain('data-testid="home-highlights"');
    expect(html).not.toContain('data-testid="rank-stack"');
    expect(html).toMatch(/id="community-heading"[^>]*aria-labelledby="home-standing-heading"/);
    expect(html).toContain('id="home-standing-heading">Where you stand.</h2>');
  });
});

describe("Kit home SSR render: Week and Upcoming Events", () => {
  it.each([null, nonMemberSession, memberSession])("orders the bands for %j", (session) => {
    const html = renderPage(baseData({ session }));
    const headings =
      /<h[12] id="(home-heading|community-heading|home-week-heading|home-events-heading|home-standing-heading)"/g;
    const ids = Array.from(html.matchAll(headings), ([, id]) => id);
    expect(ids).toEqual(
      session?.member
        ? ["home-heading", "home-week-heading", "home-events-heading", "home-standing-heading"]
        : ["home-heading", "community-heading", "home-week-heading", "home-events-heading"],
    );
  });

  it("links to the full schedule when ongoing games fill the preview", () => {
    const upcomingEvents = ["one", "two", "three"].map((eventKey) =>
      fullnessEvent({
        eventKey,
        startsAt: new Date(NOW_MS - 3600e3),
        endsAt: new Date(NOW_MS + 3600e3),
      }),
    );
    const html = renderPage(baseData({ upcomingEvents }));
    expect(html).toContain(
      '<p>No new starts in this preview. <a href="/events">See all events</a></p>',
    );
    expect(html).toContain('data-testid="home-events-list"');
  });

  it("uses only this week's future starts and marks only the member's own RSVP", () => {
    const upcomingEvents = [
      fullnessEvent({ eventKey: "past", title: "Already started", startsAt: new Date(0) }),
      fullnessEvent({ eventKey: "this-week", title: "Saturday game" }),
      fullnessEvent({ title: "Later game", startsAt: new Date("2030-07-27T19:00:00Z") }),
    ];
    const memberRsvps = [{ eventKey: "this-week", status: "waitlisted" }];
    for (const session of [null, nonMemberSession, memberSession]) {
      const html = renderPage(baseData({ session, upcomingEvents, memberRsvps }));
      const week = html.split('id="home-week-heading"')[1]!.split("</section>")[0]!;
      expect(week).toContain("Saturday game");
      expect(week).toContain("Europe/London");
      expect(week).not.toMatch(/Already started|Later game/);
      expect(week.includes(">Waitlisted</span>")).toBe(session?.member === true);
    }
  });

  it("uses page time at the exact start and end boundaries", () => {
    const data = baseData({
      session: memberSession,
      upcomingEvents: [
        fullnessEvent({
          eventKey: "closing",
          startsAt: new Date(NOW_MS - 3600e3),
          endsAt: new Date(NOW_MS),
        }),
        fullnessEvent({
          eventKey: "opening",
          title: "Opening game",
          startsAt: new Date(NOW_MS),
        }),
      ],
      memberRsvps: [{ eventKey: "opening", status: "going" }],
    });
    const before = renderPage({ ...data, nowMs: NOW_MS - 1 });
    expect(before).toContain("Next game night: <em>Opening game</em>");
    expect(before).toContain('id="home-panel-heading">Your RSVP</h2>');
    expect(fullnessRow(before, "closing")).toContain("3 seats left");

    const at = renderPage(data);
    expect(at).toContain("The lobby is <em>open</em>.");
    expect(at).toContain("No upcoming game nights");
    expect(at).toContain("No upcoming RSVP in this preview.");
    expect(fullnessRow(at, "closing")).toContain("Ended");
    const week = (html: string) => html.split('id="home-week-heading"')[1]?.split("</section>")[0];
    expect(week(at)).toContain("Opening game");
    expect(week(renderPage({ ...data, nowMs: NOW_MS + 1 }))).toContain(
      "No new starts in this preview.",
    );
  });
});

describe("Kit home SSR render: join band", () => {
  function band(html: string): string {
    return html.split('<section class="join-band"')[1]?.split("</section>")[0] ?? "";
  }

  it("offers the shared introduction and sign-in to guests and non-members", () => {
    for (const session of [null, nonMemberSession]) {
      const content = band(renderPage(baseData({ session })));
      expect(content).toContain("Pull up a");
      expect(content).toContain(JOIN_INTRO);
      expect(content).toContain('href="/join" data-testid="join-band-join"');
    }
  });

  it("suppresses the whole band for members, even after join failure", () => {
    for (const notice of [null, "join_failed"]) {
      expect(band(renderPage(baseData({ session: memberSession, notice })))).toBe("");
    }
  });

  it("prioritizes the outage invite over a join failure", () => {
    const content = band(renderPage(baseData({ sessionUnavailable: true, notice: "join_failed" })));
    expect(content).toContain("Sign-in isn't answering right now.");
    expect(content).toContain('href="/join" data-testid="join-band-invite"');
    expect(content).not.toContain('data-testid="join-band-join"');
    expect(content).not.toContain("The bot couldn't add you");
  });

  it("offers the invite path after a healthy non-member join failure", () => {
    const content = band(
      renderPage(baseData({ session: nonMemberSession, notice: "join_failed" })),
    );
    expect(content).toContain("The bot couldn't add you just now.");
    expect(content).toContain('href="/join" data-testid="join-band-invite"');
    expect(content).not.toContain('data-testid="join-band-join"');
  });
});

describe("Kit home SSR render: notice slot and one-shot flash", () => {
  it("renders the flashed confirmation ahead of any notice", () => {
    const html = renderPage(baseData({ notice: "joined", joinResult: "added" }));
    expect(html).toContain('data-testid="join-result"');
    expect(html).toContain(HOME_JOIN_RESULT_COPY.added);
    expect(html).not.toContain('data-testid="notice"');
  });

  it("renders the reinvite action for an already-member flash", () => {
    const html = renderPage(baseData({ joinResult: "already_member" }));
    expect(html).toContain(HOME_JOIN_RESULT_COPY.alreadyInServer);
    expect(html).toContain('data-testid="reinvite-link"');
  });

  it("renders a failure notice with no banner when the flash is suppressed", () => {
    const html = renderPage(baseData({ notice: "join_failed", joinResult: null }));
    expect(html).toContain('data-testid="notice"');
    expect(html).toContain(HOME_NOTICES.join_failed);
    expect(html).not.toContain('data-testid="join-result"');
  });
});

describe("Kit home SSR render: independently degraded panels", () => {
  it("does not substitute legacy counts when the snapshot is unavailable", () => {
    const html = renderPage(baseData({ countsSnapshot: null }));
    expect(html).not.toContain('data-testid="member-count"');
    expect(html).not.toContain("Last seen");
    expect(html).toContain('data-testid="rank-stack"');
    expect(html).toContain("Prospect");
    expect(html).not.toMatch(/Soldier|Veteran|Legend/);
  });

  it("shows a real zero rank count as 0", () => {
    const html = renderPage(
      baseData({
        counts: {
          memberCount: 10,
          onlineCount: null,
          ranks: [{ key: "prospect", label: "Prospect", memberCount: 0 }],
        },
      }),
    );
    expect(html).toMatch(/<dt>Prospect<\/dt>\s*<dd>0<\/dd>/);
  });

  it("names the empty schedule and asks guests to join once", () => {
    const html = renderPage(baseData());
    expect(html).toContain('data-testid="home-events-empty"');
    expect(html).toContain("Nothing scheduled yet.");
    expect(html).toContain("No new starts in this preview.");
    expect(html).toContain('data-state="empty"');
    expect(html).toContain('href="/join" data-testid="home-events-empty-link"');
    expect(html).not.toContain('data-testid="home-events-join"');
    for (const session of [null, memberSession]) {
      const empty = renderPage(baseData({ session }));
      const discord = session ? "/discord" : "/join";
      expect(empty).toContain(`href="${discord}" data-testid="home-suggest-event"`);
      expect(empty).toContain("Suggest an event in Discord");
    }
  });

  it("states the events outage without hiding the rest of the page", () => {
    const html = renderPage(
      baseData({ eventsUnavailable: true, upcomingEvents: [fullnessEvent()] }),
    );
    expect(html).toContain('data-state="unavailable"');
    expect(html).toContain("Game nights are unavailable right now.");
    expect(html).toContain("<strong>Schedule unavailable</strong>");
    expect(html).toContain("We couldn’t load this week’s schedule.");
    expect(html).not.toContain('data-testid="home-events-list"');
    expect(html).toContain('href="/join" data-testid="home-events-empty-link"');
    expect(html).not.toContain('data-testid="home-suggest-event"');
    expect(html).toContain('data-testid="member-count"');
  });

  it("renders visible featured rows and a canonical event link", () => {
    const html = renderPage(
      baseData({
        featured: [{ id: "f1", title: "Night report", body: "We played.", url: null }],
        upcomingEvents: [
          {
            source: "canonical",
            eventKey: "game-night-1",
            title: "Game night",
            startsAt: new Date(Date.UTC(2030, 6, 20, 19, 0, 0)),
            timezone: "Europe/London",
            location: null,
            goingCount: 3,
            capacity: null,
          },
        ],
      }),
    );
    expect(html).toContain('data-testid="featured-content"');
    expect(html).toContain('data-testid="featured-item"');
    expect(html).toContain("Night report");
    expect(html).toContain('data-testid="home-events-list"');
    expect(html).toContain('href="/e/game-night-1"');
    expect(html).toContain("3 going");
  });

  it("renders the event band for guests and members without invented live or personal state", () => {
    const upcomingEvents = [
      {
        source: "discord",
        discordId: "123",
        title: "Community night",
        startsAt: new Date(Date.UTC(2030, 6, 20, 19)),
        timezone: "UTC",
        location: "Online",
      },
    ];
    for (const session of [null, memberSession]) {
      const html = renderPage(baseData({ session, upcomingEvents }));
      expect(html).toContain("What’s on.");
      expect(html).toContain(session?.member ? "Plan your next game." : "Come along.");
      expect(html).toContain("Community night");
      const panel = html.split('<aside class="ember-home-panel"')[1]!.split("</aside>")[0]!;
      const discord = session ? INVITE_URL : "/join";
      expect(panel).toContain(`<a href="${discord}">Open Discord</a>`);
      expect(html).toContain(`href="${discord}" data-testid="home-event-discord"`);
      expect(html).toContain("RSVP in Discord");
      expect(html).not.toContain("You’re in");
      expect(html).not.toContain("Pull me in");
    }
  });

  it("keeps the exact Hono title, canonical URL and JSON-LD marker", () => {
    const html = renderPage(baseData());
    expect(html).toContain("Together We Own — the lobby is open");
    expect(html).toContain(`<link rel="canonical" href="${APP_URL}/"`);
    expect(html).toContain('data-testid="site-jsonld"');
  });
});

describe("Kit home SSR render: one escaped structured-data block and one head identity", () => {
  it("emits exactly one site JSON-LD block that parses to the Organization and WebSite graph", () => {
    const html = renderPage(baseData({ session: memberSession }));
    const blocks = [...html.matchAll(JSON_LD_BLOCK)];
    expect(blocks.map((m) => m[1])).toEqual(["site-jsonld"]);
    const graph = JSON.parse(blocks[0]![2]!) as { "@graph": { "@type": string; "@id": string }[] };
    expect(graph["@graph"].map((node) => node["@type"])).toEqual(["Organization", "WebSite"]);
    expect(graph["@graph"][1]!["@id"]).toBe(`${APP_URL}/#website`);
  });

  it("renders one canonical link and one og:url in the head", () => {
    const html = renderPage(baseData());
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/property="og:url"/g)).toHaveLength(1);
  });
});

function fullnessEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "canonical",
    eventKey: "game-night-1",
    title: "Game night",
    startsAt: new Date(Date.UTC(2030, 6, 20, 19, 0, 0)),
    timezone: "Europe/London",
    location: null,
    goingCount: 1,
    goingOccupancy: 1,
    capacity: 4,
    ...overrides,
  };
}

function fullnessRow(html: string, key: string): string {
  const hit = [...html.matchAll(/<li class="card(?:\s[^"]*)?"[^>]*>[\s\S]*?<\/li>/g)].find(
    ([row]) => row.includes(`/e/${key}"`),
  )?.[0];
  if (!hit) throw new Error(`no teaser row for ${key}`);
  return hit.split("</li>")[0]!;
}

describe("Kit home SSR render: member standing", () => {
  const standingPanel = (html: string) =>
    html.split('data-testid="home-standing"')[1]?.split("</section>")[0];

  it("marks matching answers and highlights the earliest future own RSVP only for members", () => {
    const upcomingEvents = [
      fullnessEvent({ eventKey: "not-going", title: "Public opener" }),
      fullnessEvent({ eventKey: "later", startsAt: new Date("2031-01-01T20:00:00Z") }),
      fullnessEvent({ eventKey: "first", startsAt: new Date("2030-08-01T20:00:00Z") }),
      fullnessEvent({ eventKey: "past", startsAt: new Date("2020-01-01T20:00:00Z") }),
    ];
    const memberRsvps = [
      { eventKey: "later", status: "going" },
      { eventKey: "first", status: "waitlisted" },
      { eventKey: "past", status: "going" },
      { eventKey: "not-going", status: "not_going" },
    ];
    const html = renderPage(baseData({ session: memberSession, upcomingEvents, memberRsvps }));
    expect(fullnessRow(html, "later")).toContain(">Going</span>");
    expect(fullnessRow(html, "first")).toContain(">Waitlisted</span>");
    expect(fullnessRow(html, "not-going")).not.toContain("home-event-own-rsvp");
    const standing = standingPanel(html);
    expect(standing).toContain('href="/e/first"');
    expect(standing).toContain('datetime="2030-08-01T20:00:00.000Z"');
    expect(standing).toContain('href="/leaderboards/members?scope=relative"');
    expect(standing).not.toContain('href="/e/past"');
    expect(standing).not.toContain('href="/e/not-going"');
    expect(standing).not.toContain("Season 4");
    expect(standing).toContain(">Waitlisted</span>");
    expect(standing).not.toContain('href="/e/later"');
    const panel = html.split('<aside class="ember-home-panel"')[1]!.split("</aside>")[0]!;
    const heading = html.split('<h1 id="home-heading">')[1]?.split("</h1>")[0];
    expect(heading).toContain("Next game night: <em>Public opener</em>.");
    expect(panel).toContain('id="home-panel-heading">Your RSVP</h2>');
    expect(panel).toContain("<strong>Game night</strong>");
    expect(panel).toContain(">Waitlisted</span>");
    expect(panel).toContain('href="/e/first"');
    for (const session of [null, nonMemberSession]) {
      const guestHtml = renderPage(baseData({ session, upcomingEvents, memberRsvps }));
      expect(guestHtml).not.toContain('data-testid="home-standing"');
      expect(guestHtml).not.toContain('href="/leaderboards/members?scope=relative"');
      expect(guestHtml).toContain('data-testid="rank-stack"');
      expect(guestHtml).not.toContain("home-event-own-rsvp");
      expect(guestHtml).not.toContain('id="home-panel-heading">Your RSVP</h2>');
    }
    for (const answers of [[], [{ eventKey: "outside-teaser", status: "going" }]]) {
      const data = baseData({ session: memberSession, upcomingEvents, memberRsvps: answers });
      const publicOnly = renderPage(data);
      const preview = standingPanel(publicOnly);
      expect(preview).toContain("No upcoming RSVP in this preview.");
      expect(preview).toContain('href="/events"');
      expect(preview).not.toContain('href="/e/');
      expect(publicOnly).toContain('id="home-panel-heading">On the schedule</h2>');
    }
  });

  it("distinguishes schedule failure from no RSVP without rendering retained RSVP data", () => {
    const data = baseData({
      session: memberSession,
      upcomingEvents: [fullnessEvent({ title: "Retained event" })],
      memberRsvps: [{ eventKey: "game-night-1", status: "going" }],
      eventsUnavailable: true,
    });
    const outage = standingPanel(renderPage(data));
    expect(outage).toContain("We couldn’t load your next RSVP.");
    expect(outage).toContain('href="/discord"');
    expect(outage).toContain('href="/leaderboards/members?scope=relative"');
    expect(outage).not.toContain("No upcoming RSVP");
    expect(outage).not.toContain("Retained event");
    expect(outage).not.toContain(">Going</span>");
    expect(standingPanel(renderPage({ ...data, eventsUnavailable: false }))).toContain(
      ">Going</span>",
    );
    expect(standingPanel(renderPage({ ...data, sessionUnavailable: true }))).toBeUndefined();
  });
});

describe("Kit home SSR render: teaser fullness verdict (owned pins)", () => {
  it("marks a teaser row full from occupancy even when the named count has room", () => {
    const html = renderPage(
      baseData({
        upcomingEvents: [fullnessEvent({ goingCount: 1, goingOccupancy: 2, capacity: 2 })],
      }),
    );
    const row = fullnessRow(html, "game-night-1");
    expect(row).toContain("1 of 2 going");
    expect(row).toContain('data-testid="event-spots-left"');
    expect(row).toContain(">Full<");
  });

  it("leaves an open capped teaser row unmarked: count only, no marker node", () => {
    const html = renderPage(
      baseData({
        upcomingEvents: [
          fullnessEvent({ eventKey: "open-night", goingCount: 1, goingOccupancy: 1, capacity: 4 }),
          fullnessEvent({ eventKey: "full-night", goingCount: 2, goingOccupancy: 2, capacity: 2 }),
        ],
      }),
    );
    expect(fullnessRow(html, "full-night")).toContain(">Full<");
    const row = fullnessRow(html, "open-night");
    expect(row).toContain("1 of 4 going");
    expect(row).not.toContain("event-spots-left");
  });

  it("renders trimmed details and one prioritized availability verdict", () => {
    const cases = [
      [{ endsAt: new Date(0), rsvpOpen: false, capacity: 1 }, "Ended"],
      [{ rsvpOpen: false, capacity: 1 }, "RSVPs paused"],
      [{ capacity: 1 }, "Full"],
      [{ capacity: 2 }, "1 seat left"],
      [{ capacity: 4 }, "3 seats left"],
      [{ capacity: null }, "No seat limit"],
    ] as const;
    for (const [fields, verdict] of cases) {
      const html = renderPage(
        baseData({
          session: memberSession,
          upcomingEvents: [
            fullnessEvent({
              game: "  Wingspan  ",
              organizer_name: "  Riley  ",
              location: "Table 2",
              ...fields,
            }),
          ],
        }),
      );
      const row = fullnessRow(html, "game-night-1");
      expect(row).toContain(">Wingspan</p>");
      expect(row).toContain('data-testid="event-card-host">Hosted by Riley</p>');
      expect(row.indexOf("Wingspan")).toBeLessThan(row.indexOf("Hosted by Riley"));
      expect(row.indexOf("Hosted by Riley")).toBeLessThan(row.indexOf("Table 2"));
      expect(row).toContain(`>${verdict}</span>`);
      expect(
        row.match(/data-testid="(?:event-schedule-availability|event-spots-left)"/g),
      ).toHaveLength(1);
    }
  });

  it("omits blank details and keeps Discord availability separate from seat math", () => {
    const html = renderPage(
      baseData({
        upcomingEvents: [
          fullnessEvent({ game: "  ", organizer_name: "  " }),
          {
            source: "discord",
            discordId: "123",
            title: "Discord night",
            startsAt: new Date(Date.UTC(2030, 6, 20, 19)),
            timezone: "UTC",
            location: null,
          },
        ],
      }),
    );
    const row = fullnessRow(html, "game-night-1");
    expect(row).not.toContain("event-card-host");
    expect(row).not.toContain("Game TBA");
    expect(html).toContain(
      'RSVP in Discord · <span data-testid="event-schedule-availability">Discord-managed</span>',
    );
  });

  it("falls back to the named count for older fixtures without occupancy", () => {
    const { goingOccupancy: _dropped, ...older } = fullnessEvent({
      goingCount: 2,
      capacity: 2,
    });
    const html = renderPage(baseData({ upcomingEvents: [older] }));
    const row = fullnessRow(html, "game-night-1");
    expect(row).toContain("2 of 2 going");
    expect(row).toContain(">Full<");
  });
});
