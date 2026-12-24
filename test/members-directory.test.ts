import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { profiles, users } from "../src/db/schema";
import { memberReadResponse } from "../src/member-reads";
import {
  DIRECTORY_PAGE_SIZE,
  parseDirectorySelection,
  readMembersDirectory,
} from "../src/members-directory.server";
import { withoutSvelteMarkers } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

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
    readMembersDirectory(fixture.db, parseDirectorySelection(new URLSearchParams(query)), NOW);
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

  it("pages without repeating anybody", async () => {
    for (let n = 10; n < 10 + DIRECTORY_PAGE_SIZE; n++) await add(n, "Same name");
    const [first, second] = [await read(), await read("page=2")];
    expect(first.hasNext).toBe(true);
    expect(second.hasNext).toBe(false);
    const ids = [...first.members, ...second.members].map((row) => row.id);
    expect(ids).toHaveLength(DIRECTORY_PAGE_SIZE + 3);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("records everybody it read except the viewer", async () => {
    const audited: string[][] = [];
    const response = await memberReadResponse(
      { method: "GET", route: "/members" },
      { viewer: id(1), resource: "member-directory", action: "list", route: "members.directory" },
      async ({ subjectUserIds }) => audited.push(subjectUserIds) > 0,
      async () => Response.json(await read()),
    );
    expect(response.status).toBe(200);
    expect(audited).toEqual([[id(2), id(3)]]);
  });
});
