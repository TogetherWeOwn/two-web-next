// A first-time Sign in goes to /join, where the notice is, before anything about the visitor is
// saved and before Discord adds them. A returning member still signs in with one click.
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/session-cookie";
import { takeLoginReturn } from "../src/return-journey";
import { createMemorySessionStore, hashToken, type Sql } from "../src/sessions";
import {
  EXPIRED_WRITE_COOKIE,
  expiredWriteCookie,
  takeExpiredWrite,
  withExpiredWriteBanner,
} from "../src/write-recovery";
import { knownRoster } from "./helpers/known-roster";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import {
  bearer,
  expectIssued,
  expectSentToJoin,
  prepareSignin,
  SECRET,
  signinEnv,
  stubSigninDiscord,
} from "./helpers/signin-roster";
import app from "./app";

const IDENTIFY_ONLY = [
  "POST https://discord.com/api/v10/oauth2/token",
  "GET https://discord.com/api/v10/users/@me",
];

/** The browser keeps the last value set for each cookie. */
const kept = (response: Response, before = "") =>
  [
    ...new Map(
      [
        ...before.split("; ").filter(Boolean),
        ...response.headers.getSetCookie().map((line) => line.split(";")[0]!),
      ].map((pair) => [pair.split("=")[0], pair]),
    ).values(),
  ].join("; ");

/** What a page shows someone who lost unsaved changes when their session expired. */
async function reminder(path: string, env: Env, cookie: string) {
  const page = new Response("<body><main></main></body>", {
    headers: { "content-type": "text/html" },
  });
  const request = new Request(`${env.APP_URL}${path}`, { headers: { cookie } });
  return (await withExpiredWriteBanner(request, path, env, page)).text();
}
const REMINDER = "Your earlier changes were not saved";

const roster = (answer: () => Promise<unknown[]>) => {
  const queries: string[] = [];
  const sql = async (strings: TemplateStringsArray) => {
    queries.push(strings.join("?"));
    return answer();
  };
  return { sql: sql as unknown as Sql, queries };
};

/** Follows a Sign in link through Discord's approval with the cookies a browser would keep. */
async function signInFrom(link: string, env: Env, cookie = "") {
  const start = await app.request(link, { headers: { cookie } }, env);
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return app.request(
    `/auth/discord/callback?code=fixture-code&state=${state}`,
    { headers: { cookie: kept(start, cookie) } },
    env,
  );
}

function expectNothingSaved(response: Response, calls: string[], create: unknown) {
  expect(calls).toEqual(IDENTIFY_ONLY);
  expect(create).not.toHaveBeenCalled();
  expect(response.headers.getSetCookie().join("\n")).not.toContain(`${SESSION_COOKIE}=`);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Sign in without an account", () => {
  it("goes to /join with the return page before any save or Discord addition", async () => {
    const { sql, queries } = roster(async () => []);
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const calls = stubSigninDiscord();
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: sql });
    const response = await (await prepareSignin("oauth", env))();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/join?next=%2Fprofile");
    expectNothingSaved(response, calls, create);
    expect(queries).toEqual(["SELECT id FROM users WHERE id = ?"]);
  });

  it("goes to plain /join when no return page was asked for", async () => {
    const calls = stubSigninDiscord();
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: roster(async () => []).sql });
    const response = await signInFrom("/auth/discord", env);
    expect(response.headers.get("location")).toBe("/join");
    expectNothingSaved(response, calls, create);
  });

  it("asks for another try when the account lookup fails, and keeps the return page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = stubSigninDiscord();
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const failing = roster(async () => {
      throw new Error("lookup-detail-must-not-escape");
    });
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: failing.sql });
    const write = (await expiredWriteCookie("pending", "/profile", SECRET)).split(";")[0];
    const response = await (await prepareSignin("oauth", env, write))();
    expect(response.headers.get("location")).toBe("/?n=signin_failed");
    expectNothingSaved(response, calls, create);
    const retry = new Request(env.APP_URL, { headers: { cookie: kept(response) } });
    expect((await takeLoginReturn(retry, SECRET)).returnTo).toBe("/profile");
    expect((await takeExpiredWrite(retry, SECRET)).next).toBe("/profile");
    expect(warn).toHaveBeenCalledWith("account lookup failed", expect.any(Object));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("lookup-detail-must-not-escape");
  });

  it.each([
    ["57014", "a statement timeout"],
    ["55P03", "a lock timeout"],
  ])("goes to /join after %s (%s), then returns to the event", async (code) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = stubSigninDiscord();
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const slow = roster(async () => {
      throw Object.assign(new Error("canceled"), { name: "PostgresError", code });
    });
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: slow.sql });
    const event = "/e/01J00000000000000000000A01";
    const write = (await expiredWriteCookie("pending", event, SECRET)).split(";")[0];
    const response = await signInFrom(
      `/auth/discord?next=${encodeURIComponent(event)}`,
      env,
      write,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/join?next=${encodeURIComponent(event)}`);
    expectNothingSaved(response, calls, create);
    expect(await reminder(event, env, kept(response))).not.toContain(REMINDER);

    const recovered = { ...env, ROSTER_STORE: knownRoster } as typeof env;
    const page = await app.request(response.headers.get("location")!, {}, recovered);
    const signIn = `/auth/discord?next=${encodeURIComponent(event)}`;
    expect(await page.text()).toContain(`href="${signIn}"`);
    const retried = await signInFrom(signIn, recovered, kept(response));
    expect(retried.headers.get("location")).toBe(event);
    expect(create).toHaveBeenCalledOnce();
    expect(await reminder(event, env, kept(retried))).toContain(REMINDER);
  });

  it("drops an off-site return page when the lookup times out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubSigninDiscord();
    const slow = roster(async () => {
      throw Object.assign(new Error("canceled"), { name: "PostgresError", code: "57014" });
    });
    const env = signinEnv({ ROSTER_STORE: slow.sql });
    const response = await signInFrom("/auth/discord?next=%2F%2Fevil.example", env);
    expect(response.headers.get("location")).toBe("/join");
  });

  it("keeps the unsaved-changes reminder until Join signs the visitor in", async () => {
    stubSigninDiscord();
    const env = signinEnv({ ROSTER_STORE: roster(async () => []).sql });
    const write = (await expiredWriteCookie("pending", "/profile", SECRET)).split(";")[0];
    const signIn = await (await prepareSignin("oauth", env, write))();
    const pending = kept(signIn);
    expect(await reminder("/profile", env, pending)).not.toContain(REMINDER);
    const joined = await (await prepareSignin("join", env, pending))();
    expect(joined.headers.get("location")).toBe("/profile");
    expect(await reminder("/profile", env, kept(joined))).toContain(REMINDER);

    stubSigninDiscord(403);
    const refused = await (await prepareSignin("join", env, pending))();
    expect(refused.headers.getSetCookie().join("\n")).not.toContain(EXPIRED_WRITE_COOKIE);
  });

  it("shows the outage page when the database is down, then returns to the event", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = stubSigninDiscord();
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const down = roster(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: down.sql });
    const event = "/e/01J00000000000000000000A01";
    const write = (await expiredWriteCookie("pending", event, SECRET)).split(";")[0];
    const response = await signInFrom(
      `/auth/discord?next=${encodeURIComponent(event)}`,
      env,
      write,
    );
    expect(response.status).toBe(503);
    expectNothingSaved(response, calls, create);

    const recovered = { ...env, ROSTER_STORE: knownRoster } as typeof env;
    const retried = await signInFrom("/auth/discord", recovered, kept(response));
    expect(retried.headers.get("location")).toBe(event);
    expect(await reminder(event, env, kept(retried))).toContain(REMINDER);
  });
});

it("signs a returning member in with one click", async () => {
  const store = createMemorySessionStore();
  const calls = stubSigninDiscord();
  const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: knownRoster });
  await expectIssued(await (await prepareSignin("oauth", env))(), "oauth", store);
  expect(calls.some((call) => call.startsWith("PUT ") && call.endsWith("/members/42"))).toBe(true);
});

describe("follow-up member lookup after an unanswered guild add", () => {
  function rosterTable(initialMember: boolean) {
    const row = {
      id: "42",
      username: "Before",
      avatar: null as string | null,
      member: initialMember,
    };
    const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join("?");
      if (query.startsWith("SELECT id FROM users")) {
        return values[0] === row.id ? [{ id: row.id }] : [];
      }
      if (query.includes("member = excluded.member")) {
        row.username = String(values[1]);
        row.avatar = (values[2] as string | null) ?? null;
        row.member = Boolean(values[3]);
      } else if (query.startsWith("INSERT INTO users")) {
        row.username = String(values[1]);
        row.avatar = (values[2] as string | null) ?? null;
      }
      return [];
    };
    return { sql: sql as unknown as Sql, row };
  }

  it.each([
    ["rate limits the add (429)", 429],
    ["returns an outage on add (503)", 503],
  ])(
    "clears saved membership when PUT %s and follow-up GET proves Unknown Member (10007)",
    async (_why, putStatus) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const table = rosterTable(true);
      const store = createMemorySessionStore();
      const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: table.sql });
      stubSigninDiscord(putStatus, [], () =>
        Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 }),
      );
      const response = await (await prepareSignin("oauth", env))();
      expect(response.headers.get("location")).toBe("/?n=join_failed");
      expect(table.row.username).toBe("Roster Member");
      expect(table.row.member).toBe(false);
    },
  );

  it.each([
    ["rate limits the add (429)", 429],
    ["returns an outage on add (503)", 503],
  ])(
    "saves membership as true without granting session access when PUT %s and follow-up GET confirms member",
    async (_why, putStatus) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const table = rosterTable(false);
      const store = createMemorySessionStore();
      const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: table.sql });
      stubSigninDiscord(putStatus, [], () =>
        Response.json({ roles: [], joined_at: "2024-01-01T00:00:00Z" }),
      );
      const response = await (await prepareSignin("oauth", env))();
      expect(response.headers.get("location")).toBe("/?n=join_failed");
      expect(table.row.username).toBe("Roster Member");
      expect(table.row.member).toBe(true);
      const stored = await store.get(await hashToken(bearer(response)));
      expect(stored?.member).toBe(false);
    },
  );

  it("keeps saved membership as false when PUT is 503 and follow-up GET is inconclusive", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const table = rosterTable(false);
    const store = createMemorySessionStore();
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: table.sql });
    stubSigninDiscord(503, [], () => new Response(null, { status: 503 }));
    const response = await (await prepareSignin("oauth", env))();
    expect(response.headers.get("location")).toBe("/?n=join_failed");
    expect(table.row.username).toBe("Roster Member");
    expect(table.row.member).toBe(false);
    const stored = await store.get(await hashToken(bearer(response)));
    expect(stored?.member).toBe(false);
  });

  it.each([
    [
      "Unknown Guild (404 code 10004)",
      () => Response.json({ message: "Unknown Guild", code: 10004 }, { status: 404 }),
    ],
    ["503 outage", () => new Response(null, { status: 503 })],
    ["429 rate limit", () => new Response(null, { status: 429 })],
    ["401 unauthorized", () => new Response(null, { status: 401 })],
    ["200 member response", () => Response.json({ roles: [], joined_at: "2024-01-01T00:00:00Z" })],
  ])(
    "keeps saved membership when PUT is 503 and follow-up GET is %s",
    async (_why, memberResponse) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const table = rosterTable(true);
      const env = signinEnv({ SESSION_STORE: createMemorySessionStore(), ROSTER_STORE: table.sql });
      stubSigninDiscord(503, [], memberResponse);
      const response = await (await prepareSignin("oauth", env))();
      expect(response.headers.get("location")).toBe("/?n=join_failed");
      expect(table.row.username).toBe("Roster Member");
      expect(table.row.member).toBe(true);
    },
  );
});

describe.skipIf(!process.env.DATABASE_URL)("with a real users table (isolated schema)", () => {
  let fixture: MemberDataFixture;
  let sql: postgres.Sql;
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("search_path", fixture.schemaName);
    sql = postgres(url.href, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await sql?.end({ timeout: 0 });
    await fixture?.dispose();
  });

  it("saves nothing at Sign in, saves the account at Join, then signs in with one click", async () => {
    const users = async () => (await sql`SELECT id FROM users WHERE id = '42'`).length;
    const store = createMemorySessionStore();
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: sql });
    stubSigninDiscord();

    const first = await (await prepareSignin("oauth", env))();
    expect(first.headers.get("location")).toBe("/join?next=%2Fprofile");
    expect(await users()).toBe(0);

    await expectIssued(await (await prepareSignin("join", env))(), "join", store);
    expect(await users()).toBe(1);

    await expectIssued(await (await prepareSignin("oauth", env))(), "oauth", store);
  });

  it.each([
    ["rate limits the request", 429, true],
    ["is down", 503, true],
    ["rejects our bot token", 401, true],
    ["refuses the member", 403, false],
    ["finds the member's server list full", 400, false],
  ])("when Discord %s (%s), a member's saved membership is %s", async (_why, status, member) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sql`INSERT INTO users (id, username, member) VALUES ('42', 'Before', true)
      ON CONFLICT (id) DO UPDATE SET username = 'Before', member = true`;
    const env = signinEnv({ SESSION_STORE: createMemorySessionStore(), ROSTER_STORE: sql });
    stubSigninDiscord(status);
    const response = await (await prepareSignin("oauth", env))();
    expect(response.headers.get("location")).toBe("/?n=join_failed");
    expect(await sql`SELECT username, member FROM users WHERE id = '42'`).toEqual([
      { username: "Roster Member", member },
    ]);
  });

  it("clears saved membership in Postgres when PUT is unanswered and GET returns Unknown Member (10007)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sql`INSERT INTO users (id, username, member) VALUES ('42', 'Before', true)
      ON CONFLICT (id) DO UPDATE SET username = 'Before', member = true`;
    const env = signinEnv({ SESSION_STORE: createMemorySessionStore(), ROSTER_STORE: sql });
    stubSigninDiscord(503, [], () =>
      Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 }),
    );
    const response = await (await prepareSignin("oauth", env))();
    expect(response.headers.get("location")).toBe("/?n=join_failed");
    expect(await sql`SELECT username, member FROM users WHERE id = '42'`).toEqual([
      { username: "Roster Member", member: false },
    ]);
  });

  it("saves membership as true in Postgres without widening the session when PUT is unanswered and GET confirms member", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sql`INSERT INTO users (id, username, member) VALUES ('42', 'Before', false)
      ON CONFLICT (id) DO UPDATE SET username = 'Before', member = false`;
    const store = createMemorySessionStore();
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: sql });
    stubSigninDiscord(503, [], () =>
      Response.json({ roles: [], joined_at: "2024-01-01T00:00:00Z" }),
    );
    const response = await (await prepareSignin("oauth", env))();
    expect(response.headers.get("location")).toBe("/?n=join_failed");
    expect(await sql`SELECT username, member FROM users WHERE id = '42'`).toEqual([
      { username: "Roster Member", member: true },
    ]);
    const stored = await store.get(await hashToken(bearer(response)));
    expect(stored?.member).toBe(false);
  });

  it.each([
    [
      "55P03",
      "locked",
      async (admin: postgres.ReservedSql) => {
        await admin`BEGIN`;
        await admin`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`;
        return () => admin`ROLLBACK`;
      },
    ],
    [
      "57014",
      "slow",
      async (admin: postgres.ReservedSql) => {
        await admin`ALTER TABLE users RENAME TO users_table`;
        // A function always sleeps. A join would skip pg_sleep when no user matches.
        await admin`CREATE FUNCTION slow_users() RETURNS SETOF users_table LANGUAGE plpgsql AS
          'BEGIN PERFORM pg_sleep(2); RETURN QUERY SELECT * FROM users_table; END'`;
        await admin`CREATE VIEW users AS SELECT * FROM slow_users()`;
        return async () => {
          await admin`DROP VIEW users`;
          await admin`DROP FUNCTION slow_users()`;
          await admin`ALTER TABLE users_table RENAME TO users`;
        };
      },
    ],
  ] as const)("a %s users table (%s) sends everyone to /join", async (code, _why, block) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("search_path", fixture.schemaName);
    const other = postgres(url.href, { max: 1, onnotice: () => {} });
    const admin = await other.reserve();
    const users = async () => (await sql`SELECT username FROM users WHERE id = '42'`)[0]?.username;
    const seen: unknown[] = [];
    const watched = new Proxy(sql, {
      get: (target, property, receiver) =>
        property === "begin"
          ? (run: (tx: postgres.TransactionSql) => unknown) =>
              target.begin(run).catch((err: { code?: string }) => {
                seen.push(err.code);
                throw err;
              })
          : Reflect.get(target, property, receiver),
    });
    const store = createMemorySessionStore();
    const create = vi.spyOn(store, "create");
    const env = signinEnv({ SESSION_STORE: store, ROSTER_STORE: watched });
    const write = (await expiredWriteCookie("pending", "/profile", SECRET)).split(";")[0];
    const blockedSignIn = async () => {
      const calls = stubSigninDiscord();
      seen.length = 0;
      create.mockClear();
      const release = await block(admin);
      const response = await (await prepareSignin("oauth", env, write))().finally(release);
      expect(seen).toEqual([code]);
      expectSentToJoin(response);
      expectNothingSaved(response, calls, create);
      return kept(response);
    };
    try {
      await sql`DELETE FROM users WHERE id = '42'`;
      const firstTime = await blockedSignIn();
      expect(await users()).toBeUndefined();
      const joined = await (await prepareSignin("join", env, firstTime))();
      await expectIssued(joined, "join", store);
      expect(await users()).toBe("Roster Member");
      expect(await reminder("/profile", env, kept(joined))).toContain(REMINDER);

      await sql`UPDATE users SET username = 'Returning' WHERE id = '42'`;
      const returning = await blockedSignIn();
      expect(await users()).toBe("Returning");
      const retried = await signInFrom("/auth/discord?next=%2Fprofile", env, returning);
      await expectIssued(retried, "oauth", store);
      expect(await reminder("/profile", env, kept(retried))).toContain(REMINDER);
    } finally {
      admin.release();
      await other.end({ timeout: 0 });
    }
  });
});
