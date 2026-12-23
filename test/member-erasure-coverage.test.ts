import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { schemaFiles } from "../ci/schema-files.mjs";
import { activityLog, events, featuredContents } from "../src/db/admin-schema";
import { eventEchoMembers } from "../src/db/dormant-schema";
import { schema } from "../src/db/index";
import { observeMemberReads } from "../src/db/member-reads";
import { validateNonSensitiveRead } from "../src/db/read-classification";
import { webSessionGrace, webSessions } from "../src/db/schema";
import { ERASURE_TABLES, eraseMember } from "../src/member-erasure";
import { keyedMemberRead, MemberReadRefused, memberReadResponse } from "../src/member-reads";
import { migrate } from "../src/sessions";
import { seedAlertEmails } from "./helpers/alert-emails";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import type { MemberDataFixture } from "./helpers/member-data-db";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const drizzleDir = join(root, "drizzle");
const srcDir = join(root, "src");
const docsPath = join(root, "docs", "member-erasure.md");
const ledgerPath = join(root, "docs", "retention-ledger.md");

type LocatedColumn = { table: string; column: string; source: string };
type ForeignKey = {
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  cascades: boolean;
};

const MEMBER_KEYED_COLUMNS = new Set([
  "user_id",
  "discord_id",
  "viewer_discord_id",
  "viewer_user_id",
  "subject_user_ids",
  "subject_id",
  "causer_id",
  "created_by",
  "member_id",
  "reporter_id",
]);

const CASCADED_COLUMNS = [
  "game_review_reports.reporter_id",
  "game_reviews.member_id",
  "member_alert_emails.member_id",
  "member_game_editions.member_id",
  "member_game_lists.member_id",
  "member_steam_games.member_id",
  "member_steam_link_requests.member_id",
  "member_steam_links.member_id",
];

const isMemberKeyed = (table: string, column: string): boolean =>
  (table === "users" && column === "id") || MEMBER_KEYED_COLUMNS.has(column);

const RETAINED = new Map<string, string>([
  ["events.created_by", "identifying authorship mark, retained with the content row"],
  ["featured_contents.created_by", "identifying authorship mark, retained with the content row"],
  ["member_data_access_logs.viewer_discord_id", "append-only access evidence, 90-day prune"],
  ["member_data_access_logs.viewer_user_id", "append-only access evidence, 90-day prune"],
  ["member_data_access_logs.subject_user_ids", "append-only access evidence, 90-day prune"],
  ["activity_log.causer_id", "append-only moderation evidence, retained indefinitely"],
  ["activity_log.subject_id", "append-only moderation evidence, retained indefinitely"],
]);

const COLUMN_TYPES =
  "bigserial|serial|text|varchar|boolean|smallint|integer|bigint|timestamp|timestamptz|jsonb|uuid|numeric|real|bytea|date|time|interval|char";
const CREATE_TABLE_OPEN_RE = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?"?([A-Za-z0-9_]+)"?\s*\(/gi;
const ADD_COLUMN_RE =
  /ALTER TABLE\s+"?([A-Za-z0-9_]+)"?\s+ADD COLUMN\s+(?:IF NOT EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi;
const ADD_FOREIGN_KEY_RE =
  /ALTER TABLE\s+"(\w+)"\s+ADD CONSTRAINT\s+"\w+"\s+FOREIGN KEY\s+\("(\w+)"\)\s+REFERENCES\s+"public"\."(\w+)"\("(\w+)"\)\s+ON DELETE\s+(\w+)/gi;
const COLUMN_DEF_RE = new RegExp(`^\\s*"?(\\w+)"?\\s+(?:${COLUMN_TYPES})\\b`, "i");

function columnsFromCreateTable(text: string, source: string): LocatedColumn[] {
  const found: LocatedColumn[] = [];
  for (const match of text.matchAll(CREATE_TABLE_OPEN_RE)) {
    const table = match[1]!;
    let depth = 1;
    let i = match.index! + match[0].length;
    const bodyStart = i;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      i++;
    }
    const body = text.slice(bodyStart, i - 1);
    let seg = "";
    let segDepth = 0;
    const parts: string[] = [];
    for (const ch of body) {
      if (ch === "(") segDepth++;
      else if (ch === ")") segDepth--;
      if (ch === "," && segDepth === 0) {
        parts.push(seg);
        seg = "";
      } else {
        seg += ch;
      }
    }
    parts.push(seg);
    for (const part of parts) {
      const def = COLUMN_DEF_RE.exec(part);
      if (def) found.push({ table, column: def[1]!, source });
    }
  }
  return found;
}

function columnsFromSqlText(text: string, source: string): LocatedColumn[] {
  const found: LocatedColumn[] = [];
  for (const match of text.matchAll(ADD_COLUMN_RE)) {
    found.push({ table: match[1]!, column: match[2]!, source });
  }
  found.push(...columnsFromCreateTable(text, source));
  return found;
}

function erasureDeleteKeys(): Map<string, string> {
  const text = readFileSync(join(root, "src/member-erasure.ts"), "utf8");
  const keys = new Map<string, string>();
  for (const match of text.matchAll(
    /delete\s+from\s+"?([A-Za-z0-9_]+)"?\s+where\s+"?([A-Za-z0-9_]+)"?\s*=/gi,
  )) {
    keys.set(match[1]!, match[2]!);
  }
  return keys;
}

const DRIZZLE_TABLE_RE = /pgTable\(\s*"([A-Za-z0-9_]+)"/g;
const DRIZZLE_COLUMN_RE =
  /\b(text|varchar|boolean|smallint|integer|bigint|bigserial|serial|uuid|timestamp|jsonb)\(\s*"([A-Za-z0-9_]+)"/g;

function columnsFromDrizzleTables(text: string, source: string): LocatedColumn[] {
  const tables: { name: string; index: number }[] = [];
  for (const match of text.matchAll(DRIZZLE_TABLE_RE)) {
    tables.push({ name: match[1]!, index: match.index! });
  }
  const found: LocatedColumn[] = [];
  for (const match of text.matchAll(DRIZZLE_COLUMN_RE)) {
    let owner: string | null = null;
    for (const table of tables) {
      if (table.index < match.index!) owner = table.name;
      else break;
    }
    if (owner) found.push({ table: owner, column: match[2]!, source });
  }
  return found;
}

function collectMigrationColumns(dbDir = join(srcDir, "db")): LocatedColumn[] {
  const found: LocatedColumn[] = [];
  for (const file of readdirSync(drizzleDir).filter((f) => f.endsWith(".sql"))) {
    const text = readFileSync(join(drizzleDir, file), "utf8");
    found.push(...columnsFromSqlText(text, `drizzle/${file}`));
  }
  for (const rel of ["src/sessions.ts", "src/join/service.ts"]) {
    found.push(...columnsFromSqlText(readFileSync(join(root, rel), "utf8"), rel));
  }
  for (const file of schemaFiles(dbDir)) {
    const rel = `src/db/${file}`;
    found.push(...columnsFromDrizzleTables(readFileSync(join(dbDir, file), "utf8"), rel));
  }
  const seen = new Set<string>();
  return found.filter((c) => {
    const key = `${c.table}.${c.column}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectMigrationForeignKeys(): ForeignKey[] {
  return readdirSync(drizzleDir)
    .filter((file) => file.endsWith(".sql"))
    .flatMap((file) => [
      ...readFileSync(join(drizzleDir, file), "utf8").matchAll(ADD_FOREIGN_KEY_RE),
    ])
    .map((match) => ({
      table: match[1]!,
      column: match[2]!,
      refTable: match[3]!,
      refColumn: match[4]!,
      cascades: match[5]!.toLowerCase() === "cascade",
    }));
}

function auditCoverage(columns: LocatedColumn[], foreignKeys: ForeignKey[]) {
  const docs = readFileSync(docsPath, "utf8");
  const ledger = readFileSync(ledgerPath, "utf8");
  const published = new Set([...ledger.matchAll(/^\| `(\w+)`/gm)].map((match) => match[1]!));
  const erased = new Set([...erasureDeleteKeys()].map(([table, column]) => `${table}.${column}`));
  const keyed = new Set(
    columns
      .filter(({ table, column }) => isMemberKeyed(table, column))
      .map(({ table, column }) => `${table}.${column}`),
  );
  const cascaded = new Set<string>();
  for (let before = -1; before !== keyed.size + cascaded.size; ) {
    before = keyed.size + cascaded.size;
    for (const { table, column, refTable, refColumn, cascades } of foreignKeys) {
      const key = `${table}.${column}`;
      const target = `${refTable}.${refColumn}`;
      if (keyed.has(target)) keyed.add(key);
      if (cascades && (erased.has(target) || cascaded.has(target))) cascaded.add(key);
    }
  }
  return {
    cascaded: [...cascaded].sort(),
    uncovered: [...keyed]
      .filter((key) => !erased.has(key) && !cascaded.has(key) && !RETAINED.has(key))
      .sort(),
    undocumented: [...keyed]
      .filter((key) => {
        const [table, column] = key.split(".");
        if (cascaded.has(key)) return !docs.includes(`| \`${table}\` | \`${column}\``);
        return RETAINED.has(key) && !docs.includes(table!);
      })
      .sort(),
    unpublished: [...new Set([...keyed].map((key) => key.split(".")[0]!))]
      .filter((table) => !published.has(table))
      .sort(),
  };
}

function erasedTables(): Map<string, string> {
  const { cascaded } = auditCoverage(collectMigrationColumns(), collectMigrationForeignKeys());
  return new Map([
    ...erasureDeleteKeys(),
    ...cascaded.map((key) => key.split(".") as [string, string]),
  ]);
}

function keyedReadOwners(): Map<string, string> {
  const text = readFileSync(join(srcDir, "db/member-reads.ts"), "utf8");
  const body = /const owners\b[^{]*\{([^}]*)\}/.exec(text)?.[1] ?? "";
  return new Map([...body.matchAll(/(\w+): "?(\w+)"?,/g)].map((match) => [match[1]!, match[2]!]));
}

function walkSrc(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walkSrc(path, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

function collectWriteBuckets(): Map<string, string[]> {
  const buckets = new Map<string, string[]>();
  const re = /([A-Za-z0-9_.-]+-write):\$\{/g;
  for (const path of walkSrc(srcDir)) {
    const lines = readFileSync(path, "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const match of line.matchAll(re)) {
        const prefix = match[1]!;
        const loc = `${relative(root, path)}:${i + 1}`;
        buckets.set(prefix, [...(buckets.get(prefix) ?? []), loc]);
      }
    });
  }
  return buckets;
}

const MEMBER_BUCKETS = [
  { prefix: "rsvp-write", constructedIn: "src/events/rsvp.ts", prunedIn: "src/events/rsvp.ts" },
  {
    prefix: "profile-write",
    constructedIn: "src/profiles/routes-admission.ts",
    prunedIn: "src/http/throttle.ts",
  },
] as const;

const hasThrottlePrune = (rel: string): boolean => {
  const text = readFileSync(join(root, rel), "utf8");
  if (!/delete\s+from\s+web_throttle_hits/i.test(text)) return false;
  if (/5\s*minutes/.test(text)) return true;
  if (!/THROTTLE_COUNTER_RETENTION_MINUTES/.test(text)) return false;
  const throttle = readFileSync(join(root, "src/http/throttle.ts"), "utf8");
  return /THROTTLE_COUNTER_RETENTION_MINUTES\s*=\s*5\b/.test(throttle);
};

describe("member-erasure coverage (DB-free migration introspection)", () => {
  it("discovers member keys in a new canonical schema module", () => {
    const dir = mkdtempSync(
      join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "schema-census-"),
    );
    try {
      for (const file of schemaFiles(join(srcDir, "db")))
        cpSync(join(srcDir, "db", file), join(dir, file));
      writeFileSync(
        join(dir, "dormant-schema.ts"),
        'pgTable("synthetic_members", { userId: text("user_id") });',
      );
      expect(collectMigrationColumns(dir)).toContainEqual({
        table: "synthetic_members",
        column: "user_id",
        source: "src/db/dormant-schema.ts",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("erases or documents every member-keyed column in the migrated schema", () => {
    const deleteKeys = erasureDeleteKeys();
    for (const table of ERASURE_TABLES) {
      expect(deleteKeys.has(table), `eraseMember has no delete for "${table}"`).toBe(true);
    }
    const columns = collectMigrationColumns();
    const { cascaded, uncovered, undocumented, unpublished } = auditCoverage(
      columns,
      collectMigrationForeignKeys(),
    );
    expect(
      uncovered.map((key) => {
        const found = columns.find(({ table, column }) => `${table}.${column}` === key);
        return `${key} (first seen in ${found?.source})`;
      }),
      "Member-keyed columns with no erasure, cascade or documented exclusion. " +
        "Delete them in eraseMember (src/member-erasure.ts) or document them in " +
        "docs/member-erasure.md with a deletion proof.",
    ).toEqual([]);
    expect(undocumented, "columns missing from docs/member-erasure.md").toEqual([]);
    expect(
      unpublished,
      "Member tables with no retention row. Add a row for each to docs/retention-ledger.md " +
        "with how long its rows live, what deletes them, and the files that prove it.",
    ).toEqual([]);
    expect(cascaded).toEqual(CASCADED_COLUMNS);
    const tables = new Set(columns.map((c) => c.table));
    for (const table of ERASURE_TABLES) {
      expect(tables.has(table), `erasure table "${table}" has no migrated definition`).toBe(true);
    }
  });

  it("gives every erased table a member column or a refusal in keyed reads", () => {
    const owners = keyedReadOwners();
    const undeclared = [...erasedTables()].filter(
      ([table, column]) => ![column, "null"].includes(owners.get(table) ?? ""),
    );
    expect(undeclared, "declare these tables in src/db/member-reads.ts").toEqual([]);
  });

  it("refuses a classified read that touches any erased table", () => {
    const allowed: string[] = [];
    for (const [kind, table] of [
      ["events", events],
      ["featured", featuredContents],
      ["activity-log", activityLog],
    ] as const) {
      const fields = [{ path: ["id"], field: table.id }];
      const statement = `select "id" from "${getTableName(table)}"`;
      expect(() => validateNonSensitiveRead(kind, statement, fields)).not.toThrow();
      for (const erased of erasedTables().keys()) {
        const touching = `${statement} where exists (select 1 from "${erased}")`;
        try {
          validateNonSensitiveRead(kind, touching, fields);
          allowed.push(`${kind} read ${erased}`);
        } catch (error) {
          expect(error).toBeInstanceOf(MemberReadRefused);
        }
      }
    }
    expect(allowed).toEqual([]);
  });

  it("retains activity_log outside the narrow game-review retention routine", () => {
    const docs = readFileSync(docsPath, "utf8");
    expect(docs).toContain("activity_log");
    expect(docs).toContain("retained indefinitely per CISO decision");
    expect(docs).toContain("three-year cutoff for `admin.game-reviews.decide`");
    const postgresJobs = readFileSync(join(root, "src/jobs/postgres.ts"), "utf8");
    expect(postgresJobs).not.toContain("activity_log");
    const migrationsDoc = readFileSync(join(root, "docs/db-migrations.md"), "utf8");
    expect(postgresJobs).toContain("select prune_game_review_decisions");
    expect(migrationsDoc).toMatch(
      /prune only\s+`admin\.game-reviews\.decide` rows older than three years/,
    );
    expect(migrationsDoc).toMatch(/Other `activity_log` rows remain append-only/);
  });

  it("proves each Discord-embedding write bucket is ephemeral with a prune", () => {
    const buckets = collectWriteBuckets();
    expect(
      [...buckets.keys()].sort(),
      `unexpected write-bucket set (each entry is prefix -> locations): ${JSON.stringify([
        ...buckets.entries(),
      ])}. A new *-write:\${...} bucket embeds a member id: erase it in ` +
        "eraseMember or document its ephemeral exclusion with a deletion proof.",
    ).toEqual(MEMBER_BUCKETS.map((b) => b.prefix).sort());
    const docs = readFileSync(docsPath, "utf8");
    for (const { prefix, constructedIn, prunedIn } of MEMBER_BUCKETS) {
      const locations = buckets.get(prefix) ?? [];
      expect(
        locations.some((loc) => loc.startsWith(constructedIn)),
        `${prefix} bucket must still be constructed in ${constructedIn} (seen: ${locations.join(", ")})`,
      ).toBe(true);
      expect(hasThrottlePrune(prunedIn), `${prefix} prune proof missing in ${prunedIn}`).toBe(true);
      for (const needle of [prefix, "web_throttle_hits"]) {
        expect(docs.includes(needle), `docs/member-erasure.md must name ${needle}`).toBe(true);
      }
    }
    expect(
      /five\s+minutes|5-minute/i.test(docs),
      "docs/member-erasure.md must record the 5-minute throttle-bucket retention",
    ).toBe(true);
    expect(/prune/i.test(docs), "docs/member-erasure.md must describe the prune proof").toBe(true);
    expect(readFileSync(join(root, "src/profiles/routes-admission.ts"), "utf8")).toContain(
      "checkJoinThrottle",
    );
  });
});

describe("member-erasure coverage (migrated Postgres)", () => {
  const ERASED = "100000000000000301";
  const KEPT = "100000000000000302";
  const REPORTER = "100000000000000303";
  let fixture: MemberDataFixture;

  useEventReadFixture(async (created) => {
    fixture = created;
    const sql = fixture.client;
    await migrate(sql as unknown as Parameters<typeof migrate>[0]);
    await sql`insert into games (igdb_id, slug) values (1, 'synthetic-game')`;
    for (const [id, steamId] of [
      [ERASED, "76561198000000301"],
      [KEPT, "76561198000000302"],
      [REPORTER, "76561198000000303"],
    ] as const) {
      await sql`insert into users (id, username, member) values (${id}, ${`synthetic-${id}`}, true)`;
      await sql`insert into member_steam_link_requests (member_id, state_hash, expires_at)
        values (${id}, ${`state-${id}`}, '2099-01-01T00:00:00Z')`;
      await sql`insert into member_steam_links (member_id, steam_id64) values (${id}, ${steamId})`;
      await sql`insert into member_steam_games (member_id, app_id, playtime_minutes)
        values (${id}, 440, 90)`;
      await sql`insert into member_game_lists (member_id, igdb_id, list) values (${id}, 1, 'wishlist')`;
      await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region)
        values (${id}, 1, 'steam', '440', 'GB')`;
      await sql`insert into game_reviews (member_id, igdb_id, rating) values (${id}, 1, 5)`;
    }
    const expiresAt = "2099-01-01T00:00:00Z";
    await seedAlertEmails(sql, {
      confirmed: [{ memberId: KEPT, confirmedAt: "2026-01-01T00:00:00Z", expiresAt }],
      unconfirmed: [
        { memberId: ERASED, expiresAt },
        { memberId: REPORTER, expiresAt },
      ],
    });
    for (const [reporter, author] of [
      [ERASED, KEPT],
      [KEPT, REPORTER],
      [REPORTER, ERASED],
    ] as const)
      await sql`insert into game_review_reports (review_id, reporter_id, reason)
        select id, ${reporter}, 'other' from game_reviews where member_id = ${author}`;
  }, "Member erasure coverage tests");

  const auditCatalog = async (sql: postgres.ISql) =>
    auditCoverage(
      await sql<LocatedColumn[]>`
        select table_name as "table", column_name as "column", 'catalog' as source
        from information_schema.columns where table_schema = current_schema()`,
      await sql<ForeignKey[]>`
        select source.relname as "table", source_column.attname as "column",
          target.relname as "refTable", target_column.attname as "refColumn",
          fk.confdeltype = 'c' as cascades
        from pg_constraint fk
        cross join lateral unnest(fk.conkey, fk.confkey) as pair(source_number, target_number)
        join pg_class source on source.oid = fk.conrelid
        join pg_class target on target.oid = fk.confrelid
        join pg_attribute source_column
          on source_column.attrelid = source.oid and source_column.attnum = pair.source_number
        join pg_attribute target_column
          on target_column.attrelid = target.oid and target_column.attnum = pair.target_number
        where fk.contype = 'f' and source.relnamespace = current_schema()::regnamespace`,
    );

  const cascadedRows = async (id: string) => {
    const rows: Record<string, unknown[]> = {};
    for (const key of (await auditCatalog(fixture.client)).cascaded) {
      const [table, column] = key.split(".") as [string, string];
      rows[key] = [
        ...(await fixture.client`select * from ${fixture.client(table)}
          where ${fixture.client(column)} = ${id}`),
      ];
    }
    return rows;
  };

  it("covers every member key in the migrated catalog", async () => {
    expect(await auditCatalog(fixture.client)).toEqual({
      cascaded: CASCADED_COLUMNS,
      uncovered: [],
      undocumented: [],
      unpublished: [],
    });
  });

  const recreateForeignKey = (table: string, action: string) =>
    `alter table ${table} drop constraint ${table}_member_id_users_id_fk,
      add foreign key (member_id) references users (id) ${action}`;

  it.each([
    {
      drift: "a member_id without a foreign key",
      ddl: "create table synthetic_notes (member_id text)",
      uncovered: ["synthetic_notes.member_id"],
      undocumented: [],
    },
    {
      drift: "an unfamiliar column name that references users",
      ddl: "create table synthetic_notes (author text references users (id))",
      uncovered: ["synthetic_notes.author"],
      undocumented: [],
    },
    {
      drift: "a cascade missing from the documentation",
      ddl: "create table synthetic_notes (author text references users (id) on delete cascade)",
      uncovered: [],
      undocumented: ["synthetic_notes.author"],
    },
    {
      drift: "a foreign key that no longer cascades",
      ddl: recreateForeignKey("member_game_editions", "on delete restrict"),
      uncovered: ["member_game_editions.member_id"],
      undocumented: [],
    },
    {
      drift: "a broken link in a cascade chain",
      ddl: recreateForeignKey("member_steam_links", ""),
      uncovered: ["member_steam_games.member_id", "member_steam_links.member_id"],
      undocumented: [],
    },
  ])("detects $drift", async ({ ddl, uncovered, undocumented }) => {
    const rollback = new Error("rollback synthetic drift");
    let audit: Awaited<ReturnType<typeof auditCatalog>> | undefined;
    await fixture.client
      .begin(async (tx) => {
        await tx.unsafe(ddl);
        audit = await auditCatalog(tx);
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(audit).toMatchObject({ uncovered, undocumented });
  });

  it("names the members in a keyed read of each member table or refuses it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tables = Object.values(schema).filter((value) => is(value, PgTable));
    const outcomes: Record<string, unknown> = {};
    const cascaded = (await auditCatalog(fixture.client)).cascaded.map((key) => {
      const table = tables.find((candidate) => getTableName(candidate) === key.split(".")[0]);
      if (!table) throw new Error(`${key} has no Drizzle table`);
      return table;
    });
    for (const table of [...cascaded, eventEchoMembers, webSessions, webSessionGrace]) {
      const read = { resource: "member", action: "list", route: "test.coverage" } as const;
      let subjects: string[] = [];
      const response = await memberReadResponse(
        { method: "GET", route: read.route },
        { ...read, viewer: ERASED },
        async (entry) => {
          subjects = entry.subjectUserIds;
          return true;
        },
        async () =>
          Response.json(
            await keyedMemberRead(() => observeMemberReads(fixture.db).select().from(table)),
          ),
      );
      outcomes[getTableName(table)] = response.status === 200 ? subjects : response.status;
    }
    vi.restoreAllMocks();
    const others = [KEPT, REPORTER];
    expect(outcomes).toEqual({
      game_review_reports: others,
      game_reviews: others,
      member_alert_emails: others,
      member_game_editions: others,
      member_game_lists: others,
      member_steam_games: 503,
      member_steam_link_requests: 503,
      member_steam_links: others,
      event_echo_members: 503,
      web_sessions: 503,
      web_session_grace: 503,
    });
  });

  it("erases one member's rows from every cascaded table and keeps other members' rows", async () => {
    const sql = fixture.client as unknown as Parameters<typeof eraseMember>[0];
    const [erased, kept, reporter] = [
      await cascadedRows(ERASED),
      await cascadedRows(KEPT),
      await cascadedRows(REPORTER),
    ];
    for (const rows of [erased, kept, reporter])
      for (const [key, found] of Object.entries(rows))
        expect(found, `${key} needs one synthetic row per member`).toHaveLength(1);

    await eraseMember(sql, ERASED, { dryRun: true });
    expect(await cascadedRows(ERASED)).toEqual(erased);

    expect(await eraseMember(sql, ERASED, { dryRun: false })).toMatchObject({ users: 1 });
    expect(await cascadedRows(ERASED)).toEqual(
      Object.fromEntries(Object.keys(erased).map((key) => [key, []])),
    );
    expect(await cascadedRows(KEPT)).toEqual(kept);
    expect(await cascadedRows(REPORTER)).toEqual({
      ...reporter,
      "game_review_reports.reporter_id": [],
    });
    expect([...(await fixture.client`select id from users order by id`)]).toEqual([
      { id: KEPT },
      { id: REPORTER },
    ]);
  });
});
