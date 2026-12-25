import { renderCalCard } from "./helpers/event-pages";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { serializeSigned } from "hono/utils/cookie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./helpers/site-app";
import { events } from "../src/db/admin-schema";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import type { KitRequestSession } from "../src/kit-session";
import { MAX_RETURN_DESTINATION_BYTES, safeNext } from "../src/join/service";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import type {
  EventAttendee,
  EventLink,
  EventNeighbors,
  PublicEvent,
  ViewerRsvp,
} from "../src/events/reads";
import { archiveContext } from "../src/events/archive-context";
import { parseAttendeePageParam } from "../src/events/reads";
import type { SuggestedEvent } from "../src/events/suggestions";
import { resolveKitEventDetail, type KitEventDetailStore } from "../src/events/kit-detail";

const APP_URL = "https://next.example.test";
const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PATH = `/e/${KEY}`;
const SECRET = "test-session-secret-at-least-32-bytes-long";
const MEMBER_ID = "100000000000000001";
const OUTSIDER_ID = "100000000000000099";
const ANN_ID = "100000000000000003";
const BOB_ID = "100000000000000004";
const NOW = new Date("2030-01-10T19:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const ATTENDEES: EventAttendee[] = [
  { id: ANN_ID, name: "ann" },
  { id: BOB_ID, name: "bob" },
];

const NEIGHBORS: EventNeighbors = { previous: null, next: null };
const RELATED: EventLink[] = [];
const SUGGESTIONS: SuggestedEvent[] = [];

type RouteFixtureOptions = {
  location?: string | null;
  attendeeRows?: EventAttendee[];
  goingCount?: number;
  goingOccupancy?: number;
  capacity?: number;
  status?: string;
  rsvpOpen?: boolean;
  answer?: ViewerRsvp | null;
};

function servedRow(over: Partial<typeof events.$inferSelect> = {}) {
  const start = new Date("2030-01-10T20:00:00Z");
  return {
    id: 7,
    icsSequence: 4n,
    eventKey: KEY,
    title: "Chess night",
    game: "Chess",
    description: "Bring a friend & a board.",
    startsAt: start,
    endsAt: new Date("2030-01-10T22:00:00Z"),
    timezone: "UTC",
    location: "The lobby",
    capacity: 10,
    status: "published",
    rsvpOpen: true,
    discordEventId: null,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    syncRevision: 1,
    syncedRevision: 0,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: start,
    updatedAt: start,
    ...over,
  } as typeof events.$inferSelect;
}

function servedFixture(options: RouteFixtureOptions = {}) {
  const attendeeRows = options.attendeeRows ?? ATTENDEES;
  const goingCount = options.goingCount ?? attendeeRows.length;
  const goingOccupancy = options.goingOccupancy ?? goingCount;
  const row = servedRow({
    location: options.location === undefined ? "The lobby" : options.location,
    capacity: options.capacity ?? 10,
    status: options.status ?? "published",
    rsvpOpen: options.rsvpOpen ?? true,
  });
  const columns = Object.keys(getTableColumns(events)) as (keyof typeof row)[];
  const toRow = () =>
    columns.map((key) => (row[key] instanceof Date ? (row[key] as Date).toISOString() : row[key]));
  const db = drizzle(async (sql, params) => {
    if (sql.includes("row_number()")) return { rows: [] };
    if (
      sql.includes('from "rsvps"') &&
      sql.includes('inner join "users"') &&
      !sql.includes("group by")
    ) {
      return { rows: attendeeRows.map((a) => [a.id, a.name]) };
    }
    if (sql.includes('from "rsvps"')) {
      if (sql.includes("count(*)")) {
        const n = sql.includes('inner join "users"') ? goingCount : goingOccupancy;
        return { rows: [[row.id, n]] };
      }
      const answer = options.answer ?? null;
      if (!answer || params[0] !== row.id || String(params[1]) !== MEMBER_ID) return { rows: [] };
      const synced = answer.syncedToDiscordAt?.toISOString() ?? null;
      return {
        rows: [
          Object.assign([MEMBER_ID, answer.status, synced], {
            userId: MEMBER_ID,
            status: answer.status,
            syncedToDiscordAt: synced,
          }),
        ],
      };
    }
    if (sql.includes('"event_key" =')) return { rows: [toRow()] };
    return { rows: [] };
  });
  Object.assign(db, {
    transaction: async (run: (tx: Db) => Promise<unknown>) => run(db as unknown as Db),
  });
  const store = createMemorySessionStore();
  const env = {
    APP_URL: `${APP_URL}/`,
    SESSION_SECRET: SECRET,
    SESSION_STORE: store,
    ADMIN_DB: db as unknown as Db,
  } as unknown as Env;
  const cookieFor = async (userId: string, member: boolean) => {
    const token = newSessionToken();
    await store.create({
      tokenHash: await hashToken(token),
      userId,
      username: member ? "member" : "outsider",
      avatar: null,
      member,
      moderator: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return (
      await serializeSigned("__Host-two_session", token, SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
  };
  return {
    env,
    memberCookie: () => cookieFor(MEMBER_ID, true),
    outsiderCookie: () => cookieFor(OUTSIDER_ID, false),
    request: (cookie?: string, path = PATH) =>
      app.request(path, cookie ? { headers: { cookie } } : {}, env),
  };
}

const GUEST: KitRequestSession = { status: "guest", session: null };
const memberKitSession = (): KitRequestSession => ({
  status: "authenticated",
  session: { userId: MEMBER_ID, username: "member", avatar: null, member: true, moderator: false },
});
const outsiderKitSession = (): KitRequestSession => ({
  status: "authenticated",
  session: {
    userId: OUTSIDER_ID,
    username: "outsider",
    avatar: null,
    member: false,
    moderator: false,
  },
});

type KitFixtureOptions = {
  location?: string | null;
  attendees?: EventAttendee[];
  goingCount?: number;
  goingOccupancy?: number;
  capacity?: number;
  status?: string;
  rsvpOpen?: boolean;
  answer?: ViewerRsvp | null;
};

function kitRow(over: Partial<typeof events.$inferSelect> = {}) {
  const start = new Date("2030-01-10T20:00:00Z");
  return {
    id: 7,
    icsSequence: 4n,
    eventKey: KEY,
    title: "Chess night",
    game: "Chess",
    description: "Bring a friend & a board.",
    startsAt: start,
    endsAt: new Date("2030-01-10T22:00:00Z"),
    timezone: "UTC",
    location: "The lobby",
    capacity: 10,
    status: "published",
    rsvpOpen: true,
    discordEventId: null,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    syncRevision: 1,
    syncedRevision: 0,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: start,
    updatedAt: start,
    ...over,
  };
}

function kitStore(options: KitFixtureOptions = {}): KitEventDetailStore {
  const attendees = options.attendees ?? ATTENDEES;
  const goingCount = options.goingCount ?? attendees.length;
  const event = {
    ...kitRow({
      location: options.location === undefined ? "The lobby" : options.location,
      capacity: options.capacity ?? 10,
      status: options.status ?? "published",
      rsvpOpen: options.rsvpOpen ?? true,
    }),
    goingCount,
    goingOccupancy: options.goingOccupancy ?? goingCount,
  } as PublicEvent;
  return {
    dbForFn: async () => ({}) as Db,
    getEventFn: async () => event,
    neighborsFn: async () => NEIGHBORS,
    relatedFn: async () => RELATED,
    attendeesFn: async () => attendees,
    viewerRsvpFn: async () => (options.answer !== undefined ? options.answer : null),
    waitlistFn: async () => null,
    suggestionsFn: async () => SUGGESTIONS,
  };
}

const kitEnv = { APP_URL } as unknown as Env;

async function kitResolve(store: KitEventDetailStore, session: KitRequestSession, search = "") {
  const seen: Record<string, string>[] = [];
  const outcome = await resolveKitEventDetail({
    key: KEY,
    search,
    path: PATH,
    env: kitEnv,
    session,
    joinResult: null,
    setHeaders: (headers) => seen.push(headers),
    store,
  });
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.model;
}

const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile: (
    source: string,
    options: { generate: string; dev: boolean; filename: string },
  ) => { js: { code: string } };
};

async function buildKitDetailBundle() {
  const worktree = fileURLToPath(new URL("../", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "kit-honest-roster-"));
  try {
    const entry = join(scratch, "kit-honest-roster-entry.mjs");
    writeFileSync(
      entry,
      `
import { render } from "svelte/server";
import Detail from ${JSON.stringify(join(worktree, "web/src/lib/EventDetail.svelte"))};
export function renderDetail(model) {
  const { head, body } = render(Detail, { props: { model } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
`,
    );
    const outfile = join(scratch, "kit-honest-roster.mjs");
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      logLevel: "warning",
      absWorkingDir: worktree,
      nodePaths: [join(worktree, "web/node_modules"), join(worktree, "node_modules")],
      alias: { "#lib": fileURLToPath(new URL("../web/src/lib/", import.meta.url)) },
      plugins: [
        {
          name: "kit-honest-roster-svelte-ssr",
          setup(plugin) {
            plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, "utf8");
              const { js } = compile(source, {
                generate: "server",
                dev: false,
                filename: args.path,
              });
              return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
            });
          },
        },
      ],
    });
    const { renderDetail } = (await import(pathToFileURL(outfile).href)) as {
      renderDetail: (model: Record<string, unknown>) => string;
    };
    return { renderDetail };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function kitHtml(
  render: (model: Record<string, unknown>) => string,
  store: KitEventDetailStore,
  session: KitRequestSession,
  search = "",
) {
  const model = await kitResolve(store, session, search);
  return {
    html: render(model as unknown as Record<string, unknown>),
    model,
  };
}

const nudgeCopy = /sign in to see who(&#39;|')s in/i;
const membersOnlyCopy = /members.only/i;
const neutralEmptyCopy = "No one is listed as going yet.";
const noResponsesClaim = /no rsvps(\.| yet)/i;
const firstGoingClaim = /rsvp to start the list|sign in to be the first/i;
const tbdCopy = /tbd|to be (decided|announced)/i;
const stalePageCopy = "There are no more attendees on this page.";

function rosterSection(html: string, testid: string): string {
  const start = html.indexOf(`data-testid="${testid}"`);
  expect(start, `roster section ${testid}`).toBeGreaterThanOrEqual(0);
  const end = html.indexOf("</section>", start);
  return html.slice(start, end === -1 ? undefined : end);
}

function expectNeutralEmptyRoster(html: string, testid: string) {
  const section = rosterSection(html, testid);
  expect(section).toContain(neutralEmptyCopy);
  expect(section).not.toMatch(noResponsesClaim);
  expect(section).not.toMatch(firstGoingClaim);
}

function rosterJoinDestination(html: string, testid: string, joinPath: string) {
  const section = rosterSection(html, testid);
  const match = /href="([^"]+)"/.exec(section);
  expect(match, `${testid} link`).not.toBeNull();
  const href = match![1]!;
  expect(href.startsWith(`${joinPath}?next=`), `${testid} href ${href}`).toBe(true);
  const next = new URL(href, APP_URL).searchParams.get("next");
  expect(next, `${testid} next`).not.toBeNull();
  expect(next!.startsWith("//")).toBe(false);
  const nextBytes = new TextEncoder().encode(next!).byteLength;
  expect(safeNext(next), `${testid} next (${nextBytes} UTF-8 bytes) must survive auth`).toBe(next);
  expect(nextBytes).toBeLessThanOrEqual(MAX_RETURN_DESTINATION_BYTES);
  const url = new URL(next!, APP_URL);
  expect(url.origin).toBe(APP_URL);
  expect(url.pathname).toBe(PATH);
  return url;
}

function rosterJoinContext(html: string, testid: string, joinPath: string) {
  const url = rosterJoinDestination(html, testid, joinPath);
  return {
    archive: archiveContext(url.search),
    page: parseAttendeePageParam(url.searchParams.get("attendees")),
  };
}

const guestNext = `/auth/discord?next=${encodeURIComponent(PATH)}`;
const joinNext = `/join?next=${encodeURIComponent(PATH)}`;

describe("honest roster: guest nudge (?next= preserved)", () => {
  it("Served page: guest on an event with RSVPs sees the nudge, not a hidden roster", async () => {
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    const res = await source.request();
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("2 of 10 going");
    expect(html).toContain('data-testid="event-roster-guest-nudge"');
    expect(html).toMatch(nudgeCopy);
    expect(html).toContain(`href="${guestNext}"`);
    expect(html).not.toContain(">ann<");
    expect(html).not.toContain(">bob<");
    expect(html).not.toContain(ANN_ID);
    expect(html).not.toContain(BOB_ID);
  });

  it("Component: guest on an event with RSVPs sees the nudge, not a hidden roster", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const { html, model } = await kitHtml(renderDetail, kitStore(), GUEST);
    expect(html).toContain("2 of 10 going");
    expect(html).toContain('data-testid="event-roster-guest-nudge"');
    expect(html).toMatch(nudgeCopy);
    expect(html).toContain(`href="${guestNext}"`);
    expect(html).not.toContain(">ann<");
    expect(html).not.toContain(">bob<");
    expect(html).not.toContain(ANN_ID);
    expect(html).not.toContain(BOB_ID);
    // The Kit __data.json payload is the serialized load model: no identities.
    // (Bare "ann" collides with data-announcement/canonical; pin the identity
    // shapes instead: profile links, rendered names and Discord IDs.)
    const serialized = JSON.stringify({ model });
    expect(serialized).not.toContain('"name":"ann"');
    expect(serialized).not.toContain('"name":"bob"');
    expect(serialized).not.toContain(ANN_ID);
    expect(serialized).not.toContain(BOB_ID);
  });
});

describe("honest roster: signed-in non-member explainer + join path", () => {
  it("Served page: non-member sees the members-only explainer with the join path", async () => {
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    const res = await source.request(await source.outsiderCookie());
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="event-roster-members-only"');
    expect(html).toMatch(membersOnlyCopy);
    expect(html).toContain(`href="${joinNext}"`);
    expect(html).not.toContain(">ann<");
    expect(html).not.toContain(ANN_ID);
    expect(html).not.toContain(BOB_ID);
  });

  it("Component: non-member sees the members-only explainer with the join path", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const { html, model } = await kitHtml(renderDetail, kitStore(), outsiderKitSession());
    expect(html).toContain('data-testid="event-roster-members-only"');
    expect(html).toMatch(membersOnlyCopy);
    expect(html).toContain(`href="${joinNext}"`);
    expect(html).not.toContain(">ann<");
    expect(html).not.toContain(ANN_ID);
    expect(html).not.toContain(BOB_ID);
    const serialized = JSON.stringify({ model });
    expect(serialized).not.toContain('"name":"ann"');
    expect(serialized).not.toContain(ANN_ID);
    expect(serialized).not.toContain(BOB_ID);
  });
});

describe("honest roster: member empty page-1 state; page>1 unchanged", () => {
  it("Served page: member on an empty page-1 roster sees an honest empty state", async () => {
    const source = servedFixture({ attendeeRows: [], goingCount: 0 });
    const res = await source.request(await source.memberCookie());
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="event-roster-empty"');
    expectNeutralEmptyRoster(html, "event-roster-empty");
  });

  it("Component: member on an empty page-1 roster sees an honest empty state", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const { html } = await kitHtml(
      renderDetail,
      kitStore({ attendees: [], goingCount: 0 }),
      memberKitSession(),
    );
    expect(html).toContain('data-testid="event-roster-empty"');
    expectNeutralEmptyRoster(html, "event-roster-empty");
  });

  it("Served page: member on an empty page>1 keeps the existing copy byte-stable", async () => {
    const source = servedFixture({ attendeeRows: [], goingCount: 0 });
    const res = await source.request(await source.memberCookie(), `${PATH}?attendees=2`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(stalePageCopy);
    expect(html).not.toContain("event-roster-empty");
  });

  it("Component: member on an empty page>1 keeps the existing copy byte-stable", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const { html } = await kitHtml(
      renderDetail,
      kitStore({ attendees: [], goingCount: 0 }),
      memberKitSession(),
      "?attendees=2",
    );
    expect(html).toContain(stalePageCopy);
    expect(html).not.toContain("event-roster-empty");
  });
});

describe("correction: a full event never invites the first going RSVP", () => {
  const fullByNamelessSeat = { capacity: 1, goingCount: 0, goingOccupancy: 1 } as const;

  it("Signed-in member: waitlist action beside a neutral empty roster", async () => {
    const source = servedFixture({ attendeeRows: [], ...fullByNamelessSeat });
    const res = await source.request(await source.memberCookie());
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("0 of 1 going");
    expect(html).toContain('data-testid="waitlist-join"');
    expect(html).not.toContain('data-testid="rsvp-going"');
    expectNeutralEmptyRoster(html, "event-roster-empty");
  });

  it("Guest: no be-the-first invite on a full event", async () => {
    const source = servedFixture({ attendeeRows: [], ...fullByNamelessSeat });
    const res = await source.request();
    expect(res.status).toBe(200);
    const html = await res.text();
    expectNeutralEmptyRoster(html, "event-roster-guest-nudge");
  });

  it("Kit member + guest: waitlist verdict and neutral roster agree", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const member = await kitHtml(
      renderDetail,
      kitStore({ attendees: [], answer: null, ...fullByNamelessSeat }),
      memberKitSession(),
    );
    expect(member.html).toContain("0 of 1 going");
    expect(member.html).toContain('data-testid="waitlist-join"');
    expect(member.html).not.toContain('data-testid="rsvp-going"');
    expectNeutralEmptyRoster(member.html, "event-roster-empty");
    const guest = await kitHtml(
      renderDetail,
      kitStore({ attendees: [], ...fullByNamelessSeat }),
      GUEST,
    );
    expectNeutralEmptyRoster(guest.html, "event-roster-guest-nudge");
  });
});

describe("correction: empty named-going roster describes listed going, not responses", () => {
  const maybeAnswer: ViewerRsvp = { status: "maybe", syncedToDiscordAt: null };
  const waitlistedAnswer: ViewerRsvp = { status: "waitlisted", syncedToDiscordAt: null };

  it.each([
    ["a maybe answer", maybeAnswer, {}, /down as a maybe/i],
    ["a waitlisted answer", waitlistedAnswer, {}, "waitlist-leave"],
    ["a maybe answer with RSVPs paused", maybeAnswer, { rsvpOpen: false }, /RSVPs are paused/],
    ["a maybe answer on a past event", maybeAnswer, { status: "past" }, /has been and gone/],
  ])(
    "Signed-in member with %s sees no listed going, never 'no RSVPs'",
    async (_label, answer, over, stateProof) => {
      const source = servedFixture({
        attendeeRows: [],
        goingCount: 0,
        goingOccupancy: 0,
        answer,
        ...over,
      });
      const res = await source.request(await source.memberCookie());
      expect(res.status).toBe(200);
      const html = await res.text();
      if (typeof stateProof === "string") expect(html).toContain(`data-testid="${stateProof}"`);
      else expect(html).toMatch(stateProof);
      expectNeutralEmptyRoster(html, "event-roster-empty");
    },
  );

  it("Kit member: maybe, waitlisted, paused and past all read as no listed going", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const cases: [string, ViewerRsvp, Partial<KitFixtureOptions>, RegExp | string][] = [
      ["maybe", maybeAnswer, {}, /down as a maybe/i],
      ["waitlisted", waitlistedAnswer, {}, "waitlist-leave"],
      ["paused maybe", maybeAnswer, { rsvpOpen: false }, /RSVPs are paused/],
      ["past maybe", maybeAnswer, { status: "past" }, /has been and gone/],
    ];
    for (const [label, answer, over, stateProof] of cases) {
      const { html } = await kitHtml(
        renderDetail,
        kitStore({ attendees: [], goingCount: 0, goingOccupancy: 0, answer, ...over }),
        memberKitSession(),
      );
      if (typeof stateProof === "string")
        expect(html, label).toContain(`data-testid="${stateProof}"`);
      else expect(html, label).toMatch(stateProof);
      expectNeutralEmptyRoster(html, "event-roster-empty");
    }
  });
});

describe("correction: roster join links keep bounded validated return context", () => {
  const contextCases: [string, string, { page: number; q: string } | null, number][] = [
    [
      "valid archive and attendee page",
      "?archivePage=2&archiveQuery=raid&attendees=2",
      { page: 2, q: "raid" },
      2,
    ],
    [
      "duplicate archive page rejected, attendee page kept",
      "?archivePage=2&archivePage=3&archiveQuery=raid&attendees=2",
      null,
      2,
    ],
    [
      "invalid attendee page falls back to page one, archive kept",
      "?archivePage=2&archiveQuery=raid&attendees=0",
      { page: 2, q: "raid" },
      1,
    ],
    [
      "oversized archive query rejected, attendee page kept",
      `?archivePage=2&archiveQuery=${"x".repeat(256)}&attendees=2`,
      null,
      2,
    ],
  ];

  it("Served page: guest sign-in and non-member join roster links return with context", async () => {
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    const outsider = await source.outsiderCookie();
    for (const [label, search, archive, page] of contextCases) {
      const guestHtml = await (await source.request(undefined, `${PATH}${search}`)).text();
      expect(
        rosterJoinContext(guestHtml, "event-roster-guest-nudge", "/auth/discord"),
        `guest ${label}`,
      ).toEqual({ archive, page });
      const outsiderHtml = await (await source.request(outsider, `${PATH}${search}`)).text();
      expect(
        rosterJoinContext(outsiderHtml, "event-roster-members-only", "/join"),
        `non-member ${label}`,
      ).toEqual({ archive, page });
      expect(guestHtml).toContain(`rel="canonical" href="${APP_URL}${PATH}"`);
    }
  });

  it("Component: guest sign-in and non-member join roster links return with context", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    for (const [label, search, archive, page] of contextCases) {
      const guest = await kitHtml(renderDetail, kitStore(), GUEST, search);
      expect(
        rosterJoinContext(guest.html, "event-roster-guest-nudge", "/auth/discord"),
        `guest ${label}`,
      ).toEqual({ archive, page });
      const outsider = await kitHtml(renderDetail, kitStore(), outsiderKitSession(), search);
      expect(
        rosterJoinContext(outsider.html, "event-roster-members-only", "/join"),
        `non-member ${label}`,
      ).toEqual({ archive, page });
      expect(guest.model.canonical).toBe(`${APP_URL}${PATH}`);
      expect(guest.model.copyLink).toBe(`${APP_URL}${PATH}`);
    }
  });
});

describe.each([
  {
    audience: "guest sign-in",
    testid: "event-roster-guest-nudge",
    joinPath: "/auth/discord",
    session: GUEST,
  },
  {
    audience: "non-member join",
    testid: "event-roster-members-only",
    joinPath: "/join",
    session: outsiderKitSession(),
  },
])("boundary: $audience roster next survives auth", ({ audience, testid, joinPath, session }) => {
  const returnCases = [
    {
      label: "omits Unicode archive; keeps attendee 2",
      search: `?archivePage=2&archiveQuery=${encodeURIComponent("棋".repeat(80))}&attendees=2`,
      inputArchive: { page: 2, q: "棋".repeat(80) },
      expectedParams: [["attendees", "2"]],
    },
    {
      label: "omits tracking; keeps archive + page 2",
      search: `?archivePage=2&archiveQuery=raid&attendees=2&tracking=${"x".repeat(600)}`,
      inputArchive: { page: 2, q: "raid" },
      expectedParams: [
        ["archivePage", "2"],
        ["archiveQuery", "raid"],
        ["attendees", "2"],
      ],
    },
  ];

  it.each(returnCases)("Served page: $label", async ({ search, inputArchive, expectedParams }) => {
    expect(archiveContext(search)).toEqual(inputArchive);
    expect(new TextEncoder().encode(`${PATH}${search}`).byteLength).toBeGreaterThan(
      MAX_RETURN_DESTINATION_BYTES,
    );
    expect(safeNext(`${PATH}${search}`)).toBeNull();
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    const cookie = audience === "guest sign-in" ? undefined : await source.outsiderCookie();
    const response = await source.request(cookie, `${PATH}${search}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const destination = rosterJoinDestination(html, testid, joinPath);
    expect([...destination.searchParams.entries()].sort()).toEqual(expectedParams);
    expect(html).toContain(`rel="canonical" href="${APP_URL}${PATH}"`);
  });

  it.each(returnCases)("Kit: $label", async ({ search, inputArchive, expectedParams }) => {
    expect(archiveContext(search)).toEqual(inputArchive);
    expect(new TextEncoder().encode(`${PATH}${search}`).byteLength).toBeGreaterThan(
      MAX_RETURN_DESTINATION_BYTES,
    );
    expect(safeNext(`${PATH}${search}`)).toBeNull();
    const { renderDetail } = await buildKitDetailBundle();
    const { html, model } = await kitHtml(renderDetail, kitStore(), session, search);
    const destination = rosterJoinDestination(html, testid, joinPath);
    expect([...destination.searchParams.entries()].sort()).toEqual(expectedParams);
    expect(model.canonical).toBe(`${APP_URL}${PATH}`);
    expect(model.copyLink).toBe(`${APP_URL}${PATH}`);
  });
});

describe("honest venue: Where TBD fallback + Discord pointer", () => {
  it("Served page: venue-less detail renders a Where row with TBD + Discord pointer", async () => {
    const source = servedFixture({ location: null });
    const res = await source.request();
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<dt>Where</dt>");
    expect(html).toContain('data-testid="event-venue-tbd"');
    expect(html).toMatch(tbdCopy);
    expect(html).toMatch(/data-testid="event-venue-tbd".*?href="\/join"/s);
  });

  it("Component: venue-less detail renders a Where row with TBD + Discord pointer", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const { html } = await kitHtml(renderDetail, kitStore({ location: null }), GUEST);
    expect(html).toContain("<dt>Where</dt>");
    expect(html).toContain('data-testid="event-venue-tbd"');
    expect(html).toMatch(tbdCopy);
    expect(html).toMatch(/data-testid="event-venue-tbd".*?href="\/join"/s);
  });

  it("Served page: venue-less list cards stay clean (no TBD, no venue row)", async () => {
    const { Hono } = await import("hono");

    const cardApp = new Hono();
    cardApp.get("/card", (c) => {
      const row = {
        startsAt: new Date("2030-01-10T20:00:00Z"),
        endsAt: new Date("2030-01-10T22:00:00Z"),
        eventKey: KEY,
        title: "Chess night",
        game: "Chess",
        description: null,
        status: "published",
        location: null,
        goingCount: 2,
        goingOccupancy: 2,
        capacity: 10,
        timezone: "UTC",
      };
      return c.html(
        renderCalCard({
          e: row as never,
          zone: "UTC",
          isPast: false,
          member: false,
          inviteUrl: "/discord",
          loginReturnTo: "/events",
        }),
      );
    });
    const html = await (await cardApp.request("/card")).text();
    expect(html).not.toMatch(tbdCopy);
    expect(html).not.toContain("event-venue");
  });

  it("Component: venue-less list cards stay clean (no TBD, no venue row)", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    const store = kitStore({ location: "The lobby" });
    const model = await kitResolve(store, GUEST);
    const withRelated = {
      ...model,
      related: [
        {
          key: "01ARZ3NDEKTSV4RRFFQ69G5FAC",
          title: "Chess finals",
          whenText: "1 February 2030",
          datetime: "2030-02-01T19:00:00.000Z",
          location: null,
        },
      ],
    };
    const html = renderDetail(withRelated as unknown as Record<string, unknown>);
    expect(html).toContain("Chess finals");
    expect(html).not.toMatch(tbdCopy);
    expect(html).not.toContain("event-venue-tbd");
  });
});

describe("leak assertions: no attendee names/ids in non-member renders", () => {
  const htmlSecrets = [
    ">ann<",
    ">bob<",
    `/members/${ANN_ID}`,
    `/members/${BOB_ID}`,
    ANN_ID,
    BOB_ID,
  ];
  const jsonSecrets = [`"name":"ann"`, `"name":"bob"`, ANN_ID, BOB_ID];

  it("Served page: guest and non-member HTML carry no attendee identity", async () => {
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    for (const cookie of [undefined, await source.outsiderCookie()]) {
      const res = await source.request(cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      for (const secret of htmlSecrets) {
        expect(html).not.toContain(secret);
      }
    }
  });

  it("Component: guest and non-member HTML + __data.json carry no attendee identity", async () => {
    const { renderDetail } = await buildKitDetailBundle();
    for (const session of [GUEST, outsiderKitSession()]) {
      const { html, model } = await kitHtml(renderDetail, kitStore(), session);
      for (const secret of htmlSecrets) {
        expect(html).not.toContain(secret);
      }
      const serialized = JSON.stringify({ model });
      for (const secret of jsonSecrets) {
        expect(serialized).not.toContain(secret);
      }
      expect(model.attendees).toEqual([]);
    }
  });

  it("control: members still see the linked roster on the served page and component", async () => {
    const source = servedFixture({ attendeeRows: ATTENDEES, goingCount: 2 });
    const servedHtml = await (await source.request(await source.memberCookie())).text();
    expect(servedHtml).toContain(`<a href="/members/${ANN_ID}">ann</a>`);
    const { renderDetail } = await buildKitDetailBundle();
    const { html: kitHtmlText } = await kitHtml(renderDetail, kitStore(), memberKitSession());
    expect(kitHtmlText).toContain(`href="/members/${ANN_ID}"`);
    expect(kitHtmlText).toContain(">ann<");
  });
});
