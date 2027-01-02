import { asc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memberDataAccessLogs } from "../src/db/admin-schema";
import { profiles, users } from "../src/db/schema";
import { memberReadResponse } from "../src/member-reads";
import {
  DIRECTORY_PAGE_SIZE,
  parseDirectorySelection,
  readMembersDirectory,
} from "../src/members-directory.server";
import { createMemorySessionStore } from "../src/sessions";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { cookieFor, env, MEMBER } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";
import { createWebV1Fixture } from "./helpers/web-v1-fixture";

const DAY = 86_400_000;
const NOW = new Date("2026-12-24T15:00:00Z");
const id = (n: number) => String(100000000000001000n + BigInt(n));

it("reads a safe search and page from the address", () => {
  const parse = (query: string) => parseDirectorySelection(new URLSearchParams(query));
  expect(parse("")).toEqual({ q: "", page: 1 });
  expect(parse("q=%20Ro%00wan%20&page=3")).toEqual({ q: "Rowan", page: 3 });
  expect(parse(`q=${"x".repeat(200)}`).q).toHaveLength(80);
  for (const page of ["0", "-1", "1.5", "99999", "two"]) expect(parse(`page=${page}`).page).toBe(1);
});

describe("member list page", () => {
  const member = {
    id: id(1),
    name: "Kestrel",
    avatar: null,
    games: ["Valheim"],
    joined: "December 2026",
    isNew: true,
  };
  const data = {
    q: "",
    page: 1,
    hasNext: false,
    members: [member, { ...member, id: id(2), name: "Rowan" }],
    newcomers: [
      { id: id(1), name: "Kestrel", avatar: null, day: "Today" },
      { id: id(2), name: "Rowan", avatar: null, day: "Yesterday" },
    ],
    viewerId: id(2),
    appUrl: "https://example.test",
  };
  let renderer: Awaited<ReturnType<typeof createKitSsrRenderer>>;
  beforeAll(async () => {
    renderer = await createKitSsrRenderer("web/src/routes/members/+page.svelte");
  });
  afterAll(() => renderer?.cleanup());
  const render = (overrides = {}) =>
    withoutSvelteMarkers(renderer.renderPage({ ...data, ...overrides }));

  it("links every member to a profile and offers a hello to everyone but the viewer", () => {
    const html = render();
    for (const n of [1, 2]) expect(html).toContain(`href="/members/${id(n)}"`);
    expect(html).toContain(`href="https://discord.com/users/${id(1)}"`);
    expect(html).not.toContain(`href="https://discord.com/users/${id(2)}"`);
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).not.toContain('aria-label="Member pages"');
  });

  it("keeps the search while paging and explains an empty result", () => {
    const paged = render({ q: "a & b", page: 2, hasNext: true, newcomers: [] });
    expect(paged).toContain('href="/members?q=a+%26+b"');
    expect(paged).toContain('href="/members?q=a+%26+b&amp;page=3"');
    expect(paged).not.toContain("New this week");
    const empty = { members: [], newcomers: [] };
    expect(render({ ...empty, q: "zz" })).toContain("Nobody here has that name.");
    expect(render({ ...empty, page: 9 })).toContain("There is nobody on this page.");
  });
});

describe.skipIf(!process.env.DATABASE_URL)("member list read (real Postgres)", () => {
  let fixture: MemberDataFixture;
  const add = async (
    n: number,
    username: string,
    {
      days = 60,
      member = true,
      hidden,
    }: { days?: number; member?: boolean; hidden?: boolean } = {},
  ) => {
    await fixture.db
      .insert(users)
      .values({ id: id(n), username, member, createdAt: new Date(+NOW - days * DAY) });
    if (hidden !== undefined)
      await fixture.db
        .insert(profiles)
        .values({ userId: id(n), games: ["A", "B", "C", "D"], leaderboardOptOut: hidden });
  };
  const read = (query = "") =>
    readMembersDirectory(fixture.db, [], parseDirectorySelection(new URLSearchParams(query)), NOW);
  const names = (rows: { name: string }[]) => rows.map(({ name }) => name);

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
  });
  beforeEach(async () => {
    await add(1, "rowan", { hidden: false });
    await add(2, "Avery", { days: 1 });
    await add(3, "50%_off", { days: 3, hidden: false });
    await add(4, "Hidden", { days: 1, hidden: true });
    await add(5, "Left", { days: 1, member: false });
    await add(6, "");
  });
  afterEach(() => fixture?.reset());
  afterAll(() => fixture?.dispose());

  it("lists current members who did not hide themselves, by name", async () => {
    const { members, newcomers, hasNext } = await read();
    expect(names(members)).toEqual(["50%_off", "Avery", "rowan"]);
    expect(members[2]).toMatchObject({ games: ["A", "B", "C"], isNew: false });
    expect(newcomers.map(({ name, day }) => [name, day])).toEqual([
      ["Avery", "Yesterday"],
      ["50%_off", "3 days ago"],
    ]);
    expect(hasNext).toBe(false);
  });

  it("matches the search text literally and leaves the newcomers out", async () => {
    expect(names((await read("q=ROW")).members)).toEqual(["rowan"]);
    expect(names((await read("q=%25_")).members)).toEqual(["50%_off"]);
    expect((await read("q=hidden")).members).toEqual([]);
    expect((await read("q=a")).newcomers).toEqual([]);
  });

  it("finds a stylized name from an exact paste and from plain letters", async () => {
    await add(7, "𝓕𝓪𝓷𝓬𝔂", { hidden: false });
    await add(8, "Kael™");
    await add(9, "𝓕𝓪𝓷𝓬𝔂 hides", { hidden: true });
    const search = async (q: string) =>
      names((await read(String(new URLSearchParams({ q })))).members);
    for (const q of ["𝓕𝓪𝓷𝓬𝔂", "fancy", "Ｆａｎｃｙ"]) expect(await search(q), q).toEqual(["𝓕𝓪𝓷𝓬𝔂"]);
    for (const q of ["Kael™", "kael", "KaelTM"]) expect(await search(q), q).toEqual(["Kael™"]);
  });

  it("pages without repeating anybody", async () => {
    for (let n = 10; n < 10 + DIRECTORY_PAGE_SIZE; n++) await add(n, "Same name");
    const [first, second] = [await read(), await read("page=2")];
    expect(first.hasNext).toBe(true);
    expect(second.hasNext).toBe(false);
    const ids = [...first.members, ...second.members].map((row) => row.id);
    expect(ids).toHaveLength(DIRECTORY_PAGE_SIZE + 3);
    expect(new Set(ids).size).toBe(ids.length);
  });

  const audit = async (query = "") => {
    const audited: string[][] = [];
    let shown!: Awaited<ReturnType<typeof read>>;
    const response = await memberReadResponse(
      { method: "GET", route: "/members" },
      { viewer: id(1), resource: "member-directory", action: "list", route: "members.directory" },
      async ({ subjectUserIds }) => audited.push(subjectUserIds) > 0,
      async () => Response.json((shown = await read(query))),
    );
    expect(response.status).toBe(200);
    return { audited, shown };
  };

  it("records everybody it read except the viewer", async () => {
    expect((await audit()).audited).toEqual([[id(2), id(3)]]);
  });

  it.each(["q=same", "q=same&page=2"])("records only the people shown on %s", async (query) => {
    for (let n = 10; n < 11 + 2 * DIRECTORY_PAGE_SIZE; n++) await add(n, "Same name");
    const { audited, shown } = await audit(query);
    expect(shown.hasNext).toBe(true);
    expect(shown.members).toHaveLength(DIRECTORY_PAGE_SIZE);
    expect(audited).toEqual([shown.members.map((row) => row.id)]);
  });

  const directoryVisitor = () => {
    const sessions = createMemorySessionStore();
    let earlier = 0;
    return async (bot: object, query = "") => {
      const headers = { cookie: await cookieFor(sessions, MEMBER), accept: "text/html" };
      const bindings = {
        ...env,
        ADMIN_DB: fixture.db,
        BOT_READS: bot,
        SESSION_STORE: sessions,
      };
      const response = await site.request(`/members${query}`, { headers }, bindings);
      const rows = await fixture.db
        .select()
        .from(memberDataAccessLogs)
        .orderBy(asc(memberDataAccessLogs.id));
      const log = rows.slice(earlier);
      earlier = rows.length;
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        html: await response.text(),
        logged: log.flatMap(({ subjectUserIds }) => subjectUserIds),
      };
    };
  };

  it("names nobody whom the bot hides, and logs nobody it left out", async ({ onTestFinished }) => {
    const bot = await createWebV1Fixture(process.env.DATABASE_URL!);
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    onTestFinished(async () => {
      vi.useRealTimers();
      await bot.dispose();
    });
    const visit = directoryVisitor();
    const reads = bot.readDb();
    await bot.sql`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
    await bot.sql`create table web_v1.leaderboard_hidden_members (member_id text primary key)`;
    await bot.sql`create table web_v1.leaderboard_hide_revision (hides_revision bigint not null)`;
    await bot.sql`insert into web_v1.leaderboard_hide_revision values (1)`;
    await bot.sql`insert into web_v1.leaderboard_visibility values (${env.DISCORD_GUILD_ID}, true)`;

    // Twenty people stay visible, so hidden ones must not fill a second page.
    for (let n = 10; n < 7 + DIRECTORY_PAGE_SIZE; n++) await add(n, `Same name ${n}`);
    await add(40, "Avery hides", { days: 1 });
    await add(41, "zz hides");
    const before = await visit(reads);
    expect(before.html).toContain("Avery hides");
    expect(before.html).toContain("Next page");

    const hide = () =>
      bot.sql`insert into web_v1.leaderboard_hidden_members values (${id(40)}), (${id(41)})
        on conflict do nothing`;
    await hide();
    await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = 2`;
    await hide();
    for (const query of ["", "?page=2", "?q=hides", "?q=a"]) {
      const { status, html, logged } = await visit(reads, query);
      expect(status, query).toBe(200);
      for (const text of ["Avery hides", "zz hides", id(40), id(41)])
        expect(html, query).not.toContain(text);
      for (const hidden of [id(40), id(41)]) expect(logged, query).not.toContain(hidden);
    }
    const first = await visit(reads);
    expect(first.html).not.toContain("Next page");
    expect(first.logged).toHaveLength(DIRECTORY_PAGE_SIZE);
  });

  it.each(["changes", "is unavailable"])(
    "refuses a pending result when confirmation %s and accepts the next fresh read",
    async (confirmation) => {
      const visit = directoryVisitor();
      let markConfirmationStarted!: () => void;
      const confirmationStarted = new Promise<void>((resolve) => {
        markConfirmationStarted = resolve;
      });
      let resumeConfirmation!: () => void;
      const confirmationResumed = new Promise<void>((resolve) => {
        resumeConfirmation = resolve;
      });
      const row = { guild_id: env.DISCORD_GUILD_ID };
      const before = drizzle(async (statement) => {
        if (statement.includes("hidden.member_id")) {
          return { rows: [{ ...row, hides_revision: "1", member_id: null }] };
        }
        markConfirmationStarted();
        await confirmationResumed;
        if (confirmation === "is unavailable") throw new Error("Synthetic connection loss");
        return { rows: [{ ...row, hides_revision: "2" }] };
      });

      const pending = visit(before, "?q=Avery");
      try {
        expect(
          await Promise.race([
            confirmationStarted.then(() => "confirming"),
            pending.then(() => "response released"),
          ]),
        ).toBe("confirming");
      } finally {
        resumeConfirmation();
      }
      const refused = await pending;
      expect(refused.status).toBe(503);
      expect(refused.cacheControl).toBe("private, no-store");
      expect(refused.html).not.toContain("Avery");
      expect(refused.logged).toEqual([]);

      const after = drizzle(async (statement) => ({
        rows: [
          {
            ...row,
            hides_revision: "2",
            ...(statement.includes("hidden.member_id") ? { member_id: id(2) } : {}),
          },
        ],
      }));
      for (let attempt = 0; attempt < 2; attempt++) {
        const hidden = await visit(after, "?q=Avery");
        expect(hidden.status).toBe(200);
        expect(hidden.html).not.toContain(`href="/members/${id(2)}"`);
        expect(hidden.logged).toEqual([]);
      }
      const visible = await visit(after, "?q=rowan");
      expect(visible.status).toBe(200);
      expect(visible.html).toContain(`href="/members/${id(1)}"`);
      expect(visible.logged).toEqual([id(1)]);
    },
  );

  it("refuses a pending result when a Web opt-out commits before read completion", async () => {
    const visit = directoryVisitor();
    let markConfirmationStarted!: () => void;
    const confirmationStarted = new Promise<void>((resolve) => {
      markConfirmationStarted = resolve;
    });
    let resumeConfirmation!: () => void;
    const confirmationResumed = new Promise<void>((resolve) => {
      resumeConfirmation = resolve;
    });
    const row = { guild_id: env.DISCORD_GUILD_ID };
    const bot = drizzle(async (statement) => {
      if (statement.includes("hidden.member_id")) {
        return { rows: [{ ...row, hides_revision: "1", member_id: null }] };
      }
      markConfirmationStarted();
      await confirmationResumed;
      return { rows: [{ ...row, hides_revision: "1" }] };
    });

    const stableBot = drizzle(async (statement) => ({
      rows: [
        {
          ...row,
          hides_revision: "1",
          ...(statement.includes("hidden.member_id") ? { member_id: null } : {}),
        },
      ],
    }));
    const before = await visit(stableBot, "?q=Avery");
    expect(before.status).toBe(200);
    expect(before.html).toContain(`href="/members/${id(2)}"`);
    expect(before.logged).toEqual([id(2)]);

    const pending = visit(bot, "?q=Avery");
    try {
      expect(
        await Promise.race([
          confirmationStarted.then(() => "confirming"),
          pending.then(() => "response released"),
        ]),
      ).toBe("confirming");
      await fixture.db
        .insert(profiles)
        .values({ userId: id(2), games: [], leaderboardOptOut: true });
    } finally {
      resumeConfirmation();
    }
    const refused = await pending;
    expect(refused.status).toBe(503);
    expect(refused.cacheControl).toBe("private, no-store");
    expect(refused.html).not.toContain("Avery");
    expect(refused.logged).toEqual([]);

    const fresh = await visit(stableBot, "?q=Avery");
    expect(fresh.status).toBe(200);
    expect(fresh.html).not.toContain(`href="/members/${id(2)}"`);
    expect(fresh.logged).toEqual([]);

    const visible = await visit(stableBot, "?q=rowan");
    expect(visible.status).toBe(200);
    expect(visible.html).toContain(`href="/members/${id(1)}"`);
    expect(visible.logged).toEqual([id(1)]);
  });
});
