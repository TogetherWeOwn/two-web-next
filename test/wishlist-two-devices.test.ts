import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as adminSchema from "../src/db/admin-schema";
import { games } from "../src/db/catalog-schema";
import * as schema from "../src/db/schema";
import { createPostgresSessionStore, type SessionStore, type Sql } from "../src/sessions";
import { cookieFor, env, MEMBER, seed, SUBJECT } from "./helpers/member-data";
import {
  createMemberDataFixture,
  type MemberDataFixture,
  testDatabaseUrl,
} from "./helpers/member-data-db";
import site from "./helpers/site-app";

const GAME_ID = "00000000-0000-4000-8000-000000000001";
const STANDARD = "/games/alpha?offer=steam%3A41&region=us";
const DELUXE = "/games/alpha?offer=steam%3A42&region=us";
const standard = "Alpha Standard · PC · Steam · US";
const deluxe = "Alpha Deluxe · PC · Steam · US";
const offer = (productId: string, edition: string) => ({
  store: "steam",
  productId,
  region: "us",
  edition,
  status: "no_price",
  price: null,
});

const SAVED = "/profile#account-games";
type Edit = [game: string, list: "wishlist" | "ignored" | "none"];

/**
 * The real app and database, with two sessions for one member. They are created directly,
 * because a second login ends the first session.
 */
describe.skipIf(!process.env.DATABASE_URL)("one member's wishlist on two devices", () => {
  let fixture: MemberDataFixture;
  let sessions: SessionStore;
  let connect: () => postgres.Sql;
  const clients: postgres.Sql[] = [];

  beforeAll(async () => {
    const url = testDatabaseUrl(process.env.DATABASE_URL!);
    fixture = await createMemberDataFixture(url.href);
    connect = () => {
      const client = postgres(url.href, {
        max: 1,
        port: 5432,
        connect_timeout: 5,
        password: () => url.password,
        onnotice: () => {},
        connection: { search_path: fixture.schemaName, statement_timeout: 10_000 },
      });
      clients.push(client);
      return client;
    };
    sessions = createPostgresSessionStore(connect() as unknown as Sql);
    await fixture.db.insert(games).values({
      igdbId: 1,
      slug: "alpha",
      name: "Alpha",
      allowlisted: true,
      fetchedAt: new Date("2026-12-01T00:00:00Z"),
      staleAt: new Date("2026-12-08T00:00:00Z"),
    });
    // The first request loads the app, which can outlast the wait in together() on a busy machine.
    expect(await (await signIn()).edit("alpha", "none")).toBe(SAVED);
  });
  beforeEach(async () => {
    await fixture.reset();
    await fixture.client`delete from web_throttle_hits`;
    await seed(fixture.db);
    vi.stubGlobal("fetch", async (input: string) =>
      Response.json({
        data: input.includes("/prices")
          ? { id: GAME_ID, offers: [offer("41", "standard"), offer("42", "deluxe")] }
          : { id: GAME_ID, slug: "alpha", external_ids: { igdb: ["1"] } },
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end({ timeout: 1 })));
    await fixture?.dispose();
  });

  async function signIn(actor = MEMBER) {
    const client = connect();
    const cookie = await cookieFor(sessions, actor);
    const [backend] = await client<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const request = (path: string, form?: Record<string, string>) =>
      site.request(
        path,
        {
          method: form ? "POST" : "GET",
          headers: { cookie, origin: env.APP_URL, accept: "text/html" },
          ...(form && { body: new URLSearchParams(form) }),
        },
        {
          ...env,
          ACCOUNT_GAME_LISTS_ENABLED: "true",
          IGDB_GAMES_ENABLED: "true",
          STEAM_LINKING_ENABLED: "true",
          GDA_ENABLED: "true",
          GDA_API_URL: "https://gda.example.test",
          GDA_API_KEY: "synthetic",
          ADMIN_DB: drizzle(client, { schema: { ...schema, ...adminSchema } }),
          SESSION_STORE: sessions,
          THROTTLE_STORE: async () => connect(),
        },
      );
    return {
      pid: backend!.pid,
      request,
      edit: async (...[game, list]: Edit) => {
        const response = await request("/account/games", { game, list });
        return response.headers.get("location") ?? response.status;
      },
      /** What the profile lists, and the version an open page compares on its next check. */
      shown: async () => {
        const response = await request("/profile");
        expect(response.status).toBe(200);
        const version = response.headers.get("x-two-profile-version");
        expect(version).toBeTruthy();
        const html = await response.text();
        return {
          version,
          games: [...html.matchAll(/aria-label="Remove ([^"]+)"/g)].map((m) => m[1]),
        };
      },
    };
  }
  type Device = Awaited<ReturnType<typeof signIn>>;

  /** Holds the list tables until both edits are waiting in the database, then lets both go. */
  async function together(phone: Device, laptop: Device, edit: () => Promise<unknown>[]) {
    let edits: Promise<unknown[]> | undefined;
    await connect().begin(async (tx) => {
      await tx`lock table member_game_lists, member_game_editions in share row exclusive mode`;
      edits = Promise.all(edit());
      edits.catch(() => {});
      await vi.waitFor(
        async () => {
          const [row] = await tx`select count(*)::int as waiting from pg_stat_activity
            where pid in (${phone.pid}, ${laptop.pid}) and cardinality(pg_blocking_pids(pid)) > 0`;
          expect(row).toEqual({ waiting: 2 });
        },
        { timeout: 5_000, interval: 20 },
      );
    });
    return edits;
  }

  it.each<{ edits: string; saved: string[]; first: Edit; second: Edit; allowed: string[][] }>([
    {
      edits: "save the same edition",
      saved: [],
      first: [STANDARD, "wishlist"],
      second: [STANDARD, "wishlist"],
      allowed: [[standard]],
    },
    {
      edits: "save different editions",
      saved: [],
      first: [STANDARD, "wishlist"],
      second: [DELUXE, "wishlist"],
      allowed: [
        [standard, deluxe],
        [deluxe, standard],
      ],
    },
    {
      edits: "save one edition and remove another",
      saved: [STANDARD],
      first: [DELUXE, "wishlist"],
      second: [STANDARD, "none"],
      allowed: [[deluxe]],
    },
    {
      edits: "remove the same edition",
      saved: [STANDARD],
      first: [STANDARD, "none"],
      second: [STANDARD, "none"],
      allowed: [[]],
    },
    {
      edits: "put one game on opposite lists",
      saved: [],
      first: ["alpha", "wishlist"],
      second: ["alpha", "ignored"],
      allowed: [["Alpha from Wishlist"], ["Alpha from Ignored"]],
    },
  ])("agrees after both devices $edits at the same time", async (each) => {
    const phone = await signIn();
    const laptop = await signIn();
    for (const game of each.saved) expect(await phone.edit(game, "wishlist")).toBe(SAVED);
    const replies = await together(phone, laptop, () => [
      phone.edit(...each.first),
      laptop.edit(...each.second),
    ]);
    expect(replies).toEqual([SAVED, SAVED]);
    const shown = await phone.shown();
    expect(each.allowed).toContainEqual(shown.games);
    expect(await laptop.shown()).toEqual(shown);
  });

  it("changes nothing when a device repeats an edit whose reply was lost", async () => {
    const phone = await signIn();
    const laptop = await signIn();
    await phone.edit(STANDARD, "wishlist");
    expect((await laptop.shown()).games).toEqual([standard]);
    expect(await laptop.edit(DELUXE, "wishlist")).toBe(SAVED);
    const settled = await laptop.shown();
    expect(settled.games).toEqual([deluxe, standard]);
    expect(await phone.edit(STANDARD, "wishlist")).toBe(SAVED);
    expect(await laptop.shown()).toEqual(settled);
    expect(await phone.shown()).toEqual(settled);

    await phone.edit(DELUXE, "none");
    expect(await phone.edit(DELUXE, "none")).toBe(SAVED);
    const removed = await phone.shown();
    expect(removed.games).toEqual([standard]);
    expect(removed.version).not.toBe(settled.version);
    expect(await laptop.shown()).toEqual(removed);
  });

  it("hides the list from a signed-out device, refuses its late edit and keeps the other", async () => {
    const phone = await signIn();
    const laptop = await signIn();
    expect(await phone.edit(STANDARD, "wishlist")).toBe(SAVED);
    const kept = await laptop.shown();
    expect((await phone.request("/logout", {})).status).toBe(303);

    const profile = await phone.request("/profile");
    expect(profile.status).toBe(302);
    expect(profile.headers.has("x-two-profile-version")).toBe(false);
    expect(await profile.text()).not.toContain("Alpha");
    expect(await phone.edit(STANDARD, "none")).toBe(401);
    expect(await phone.edit(DELUXE, "wishlist")).toBe(401);
    expect(await laptop.shown()).toEqual(kept);
    expect((await (await signIn(SUBJECT)).shown()).games).toEqual([]);
  });
});
