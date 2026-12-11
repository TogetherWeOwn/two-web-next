// Member-data retention ledger pins (L7 first slice).
// Publishes docs/retention-ledger.md rows and pins each row's mechanism:
// constants (read-only) plus prune coverage. Changes no policy and no
// prune behavior; it fails when a window, mechanism, or proof drifts.
//
// Must not duplicate test/prune.test.ts or edit src/jobs/constants.ts:
// constants are imported read-only here.
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boardViewLogs, eventSyncAttempts } from "../src/db/admin-schema";
import { discordEventSnapshots, webOAuthJourneys } from "../src/db/schema";
import {
  DISCORD_CACHE_FRESH_MS,
  DISCORD_CACHE_STALE_MS,
  DISCORD_SNAPSHOT_CLEANUP_BATCH,
  DISCORD_SNAPSHOT_MAX_KEYS,
} from "../src/events/discord-snapshot";
import { ERASURE_TABLES } from "../src/member-erasure";
import { OAUTH_JOURNEY_SWEEP_BATCH_SIZE, OAUTH_JOURNEY_TTL_SECONDS } from "../src/oauth-journeys";
import {
  AGENT_EVENT_AUDIT_RETENTION_DAYS,
  backoffFor,
  BOARD_VIEW_LOG_RETENTION_DAYS,
  EVENT_SEARCH_LOG_RETENTION_DAYS,
  IDEMPOTENCY_KEY_RETENTION_DAYS,
  JOIN_ATTEMPT_RETENTION_DAYS,
  MEMBER_ACCESS_LOG_RETENTION_DAYS,
  PRUNE_CRON,
  PRUNE_DELETE_BATCH_SIZE,
  PRUNE_DELETE_MAX_BATCHES,
  SYNC_EVENT,
} from "../src/jobs/constants";
import { checkJoinThrottle, THROTTLE_COUNTER_RETENTION_MINUTES } from "../src/join/service";
import { pruneModelTables } from "../src/jobs/cron";
import { pgPruneStores, pgQueueLedger, pgUniqueLock } from "../src/jobs/postgres";
import { discardFailedJob } from "../src/jobs/redrive";
import type { PruneStores } from "../src/jobs/types";
import { createMemorySessionStore, SESSION_TTL_SECONDS } from "../src/sessions";
import { createJobsFixture, type JobsFixture } from "./helpers/jobs-db";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

const DAY = 86_400_000;

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (full.endsWith(".ts") || full.endsWith(".tsx")) out.push(full);
  }
  return out;
}

// Whole-statement mutation windows include raw SQL deletes/truncates, Drizzle
// sql-template deletes with an interpolated table object, and the Drizzle
// delete(table) form. Schema qualification, quoted identifiers and SQL
// comments must not turn a repo-wide retention pin into a token-only scan.
function deleteWindows(body: string, table: string): string[] {
  const out: string[] = [];
  const gap = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\r\n]*(?:\r?\n|$))+`;
  const tableRef = String.raw`(?:(?:"?[a-z_][\w$]*"?)\s*\.\s*)?"?${table}"?`;
  const anyTableRef = String.raw`(?:(?:"?[a-z_][\w$]*"?)\s*\.\s*)?"?[a-z_][\w$]*"?`;
  const symbols: Record<string, string> = {
    activity_log: "activityLog",
    agent_event_audits: "agentEventAudits",
    agent_event_grants: "agentEventGrants",
    agent_event_hits: "agentEventHits",
    agent_event_idempotency_keys: "agentEventIdempotencyKeys",
    discord_event_snapshots: "discordEventSnapshots",
    event_sync_attempts: "eventSyncAttempts",
    events: "events",
    featured_contents: "featuredContents",
    job_unique_locks: "jobUniqueLocks",
    profiles: "profiles",
    queue_failed_jobs: "queueFailedJobs",
    queue_jobs: "queueJobs",
    rsvps: "rsvps",
    users: "users",
    web_oauth_journeys: "webOAuthJourneys",
  };
  const symbol = symbols[table];
  // Build the symbol and alias set before the SQL pass so interpolated
  // `delete from ${table}` and `db.delete(alias)` spellings match.
  const tableNames = new Set<string>();
  if (symbol) {
    tableNames.add(symbol);
    let m: RegExpExecArray | null;
    const importedAliases = new RegExp(`\\b${symbol}\\s+as\\s+([\\w$]+)`, "g");
    while ((m = importedAliases.exec(body)) !== null) tableNames.add(m[1]!);
    // Destructured renames: const { queueJobs: jobs } = schema (or any RHS).
    const destructured = new RegExp(
      `(?:const|let|var)\\s*\\{[^}]*?\\b${symbol}\\s*:\\s*([\\w$]+)`,
      "g",
    );
    while ((m = destructured.exec(body)) !== null) tableNames.add(m[1]!);
    let foundAlias = true;
    while (foundAlias) {
      foundAlias = false;
      const names = [...tableNames].join("|");
      const assignedAliases = new RegExp(
        `\\b(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:[\\w$]+\\s*\\.\\s*)?(?:${names})\\b`,
        "g",
      );
      while ((m = assignedAliases.exec(body)) !== null) {
        if (!tableNames.has(m[1]!)) {
          tableNames.add(m[1]!);
          foundAlias = true;
        }
      }
    }
  }
  const sqlRe = new RegExp(
    `(?:delete${gap}from${gap}(?:only${gap})?${tableRef}|truncate${gap}(?:table${gap})?(?:only${gap})?(?:${anyTableRef}(?:${gap})?,(?:${gap})?)*${tableRef})`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = sqlRe.exec(body)) !== null) {
    const close = body.indexOf("`", m.index);
    out.push(body.slice(m.index, close === -1 ? m.index + 600 : close));
  }
  if (symbol) {
    const names = [...tableNames].join("|");
    // Drizzle sql-template with an interpolated table object:
    // sql`delete from ${queueJobs} ...`, sql`delete from ${schema.queueJobs} ...`,
    // and the same through a destructured/import alias. The repo already
    // interpolates schema refs into sql templates (src/hotzones/aggregates.ts).
    const ourInterp = String.raw`\$\{\s*(?:[\w$]+\s*\.\s*)*(?:${names})\s*\}`;
    const anyInterp = String.raw`\$\{\s*(?:[\w$]+\s*\.\s*)*[a-z_][\w$]*\s*\}`;
    const interpDeleteRe = new RegExp(
      String.raw`delete${gap}from${gap}(?:only${gap})?${ourInterp}`,
      "gi",
    );
    while ((m = interpDeleteRe.exec(body)) !== null) {
      const close = body.indexOf("`", m.index);
      out.push(body.slice(m.index, close === -1 ? m.index + 600 : close));
    }
    const interpTruncateRe = new RegExp(
      String.raw`truncate${gap}(?:table${gap})?(?:only${gap})?(?:(?:${anyTableRef}|${anyInterp})(?:${gap})?,(?:${gap})?)*${ourInterp}`,
      "gi",
    );
    while ((m = interpTruncateRe.exec(body)) !== null) {
      const close = body.indexOf("`", m.index);
      out.push(body.slice(m.index, close === -1 ? m.index + 600 : close));
    }
    const ormRe = new RegExp(
      `\\.\\s*delete\\s*\\(\\s*(?:[\\w$]+\\s*\\.\\s*)?(?:${names})\\s*\\)`,
      "g",
    );
    while ((m = ormRe.exec(body)) !== null) out.push(m[0]);
  }
  return out;
}

// Flags a module that writes sync-attempt rows: raw SQL inserts/updates of
// event_sync_attempts, or the Drizzle table-object form
// db.insert(eventSyncAttempts)/db.update(eventSyncAttempts), optionally
// schema-qualified. Selects (reads) never match, and deletes are the
// deleteWindows scanner's job, not this one.
function writesSyncAttempts(body: string): boolean {
  if (
    body.includes("insert into event_sync_attempts") ||
    body.includes("update event_sync_attempts")
  )
    return true;
  return /\.\s*(?:insert|update)\s*\(\s*(?:[\w$]+\s*\.\s*)*eventSyncAttempts\b/.test(body);
}

function normalizeSqlWindow(statement: string): string {
  return statement.replace(/\s+/g, " ").trim();
}

function memTable() {
  const at: Date[] = [];
  const cutoffs: Date[] = [];
  return {
    at,
    cutoffs,
    async pruneOlderThan(cutoff: Date): Promise<number> {
      cutoffs.push(cutoff);
      let n = 0;
      for (let i = at.length - 1; i >= 0; i--) {
        if (at[i]! < cutoff) {
          at.splice(i, 1);
          n++;
        }
      }
      return n;
    },
  };
}

describe("retention ledger constants (read-only)", () => {
  it("pins the member-data windows", () => {
    expect(MEMBER_ACCESS_LOG_RETENTION_DAYS).toBe(90);
    expect(JOIN_ATTEMPT_RETENTION_DAYS).toBe(90);
    expect(THROTTLE_COUNTER_RETENTION_MINUTES).toBe(5);
    expect(SESSION_TTL_SECONDS).toBe(60 * 120);
  });

  it("pins the queue retry and lock-TTL constants", () => {
    expect(SYNC_EVENT.uniqueForSeconds).toBe(300);
    expect(SYNC_EVENT.tries).toBe(6);
    expect(SYNC_EVENT.backoffSeconds).toEqual([10, 60, 300, 900, 3600]);
    expect(SYNC_EVENT.debounceSeconds).toBe(10);
    // The retry gap holds at the last value past the budget.
    expect(backoffFor(SYNC_EVENT.backoffSeconds, 99)).toBe(3600);
  });
});

describe("retention ledger doc rows", () => {
  it("publishes one row per member-data table with window, mechanism, and proof", () => {
    const doc = read("docs/retention-ledger.md");
    for (const table of [
      "member_data_access_logs",
      "activity_log",
      "web_throttle_hits",
      "web_sessions",
      "join_attempts",
    ]) {
      expect(doc, `ledger must row ${table}`).toContain(table);
    }
    expect(doc).toContain("MEMBER_ACCESS_LOG_RETENTION_DAYS");
    expect(doc).toContain("JOIN_ATTEMPT_RETENTION_DAYS");
    expect(doc).toContain("THROTTLE_COUNTER_RETENTION_MINUTES");
    expect(doc).toContain("sweepExpired");
    expect(doc).toContain("SESSION_TTL_SECONDS");
    expect(doc).toContain("2160 hours");
    expect(doc).toContain("member-erasure.md#what-is-retained-and-why");
    expect(doc).toContain("src/jobs/cron.ts");
    expect(doc).toContain("src/events/rsvp.ts:321-325");
    expect(doc).toContain("retain other entries indefinitely per CISO decision");
    // The cited line range must actually hold the prune: shifting rsvp.ts
    // without re-basing the citation fails here instead of going stale.
    // Pinned per-line so a one-line shift already breaks (line 321 must open
    // pruneThrottle, line 323 must hold the delete).
    const rsvpLines = read("src/events/rsvp.ts").split("\n");
    expect(rsvpLines[320]).toContain("pruneThrottle");
    expect(rsvpLines[322]).toContain("delete from web_throttle_hits");
  });

  it("distinguishes the throttle age cutoff from path-dependent physical cleanup", () => {
    const row = read("docs/retention-ledger.md")
      .split("\n")
      .find((line) => line.startsWith("| `web_throttle_hits` |"));
    expect(row).toBeDefined();
    expect(row).toMatch(/five minutes is an age cutoff, not a deletion timer/i);
    expect(row).toMatch(/cleanup is lazy and path-dependent/i);
    expect(row).toMatch(/expired rows can linger on a quiet site/i);
    expect(row).toMatch(/until a later request that runs cleanup/i);
    expect(row).toMatch(/after every verdict, admitted or refused/i);
    expect(row).not.toMatch(/do not run it/i);
    expect(row).not.toMatch(/(?:next|every|any) counted request(?: anywhere)?/i);
  });

  it("publishes the event-search table, access paths, and established prune window", () => {
    const doc = read("docs/retention-ledger.md");
    expect(EVENT_SEARCH_LOG_RETENTION_DAYS).toBe(90);
    for (const claim of [
      "`event_search_logs` (`public`, Drizzle `eventSearchLogs`)",
      "EVENT_SEARCH_LOG_RETENTION_DAYS = 90",
      "25 months for records from the v12 cutover onward",
      "occurred_at < cutoff",
      "1,000",
      "100 batches per table per pass",
      "recordSearch",
      "bin/import/content-funnel.mjs",
      "topZeroResultSearches",
      "src/admin/routes.tsx",
      "src/db/read-classification.ts",
    ]) {
      expect(doc, `ledger must pin event-search claim: ${claim}`).toContain(claim);
    }
    expect(read("src/jobs/postgres.ts")).toContain(
      "select id from event_search_logs where occurred_at < ${cutoff}",
    );
    expect(read("src/jobs/cron.ts")).toContain(
      "drainPruneTable(\n      (c) => stores.searchLog.pruneOlderThan(c),\n      v12PruneCutoff(now, cutoff(now, EVENT_SEARCH_LOG_RETENTION_DAYS), 25, opts?.v12EffectiveAt),",
    );
  });

  it("publishes the anonymous board-view lifecycle in its own row", () => {
    expect(BOARD_VIEW_LOG_RETENTION_DAYS).toBe(90);
    expect(PRUNE_CRON).toBe("0 0 * * *");
    expect(PRUNE_DELETE_BATCH_SIZE).toBe(1000);
    expect(PRUNE_DELETE_MAX_BATCHES).toBe(100);
    const fields = Object.values(getTableColumns(boardViewLogs)).map((column) => column.name);
    expect(fields).toEqual([
      "id",
      "normalized_board_key",
      "scope",
      "season",
      "result_count",
      "occurred_at",
    ]);
    const rows = read("docs/retention-ledger.md")
      .split("\n")
      .filter((line) => /^\| `board_view_logs`(?:\s|\|)/.test(line));
    expect(rows, "one dedicated board-view row, not the event-search row").toHaveLength(1);
    const row = rows[0]!;
    for (const claim of [
      "BOARD_VIEW_LOG_RETENTION_DAYS = 90",
      "90-day eligibility, not a deletion deadline",
      "25 months for records from the v12 cutover onward",
      "Anonymous usage fields",
      ...fields.map((field) => `\`${field}\``),
      "no user ID, session, Discord ID, IP, or username",
      "Hono (`src/hotzones/routes.tsx`, `src/leaderboards/routes.tsx`)",
      "Kit (`src/kit-hotzones.ts`, `web/src/hooks.server.ts`)",
      "best-effort `recordBoardView`",
      "anonymous describes the record, not necessarily the visitor",
      "Member-board recording follows a released HTTP 200",
      "separate from fail-closed `member_data_access_logs` auditing",
      "Daily `model:prune`",
      'PRUNE_CRON = "0 0 * * *"',
      "pruneModelTables",
      "drainPruneTable",
      "pgPruneStores().boardViews.pruneOlderThan",
      "occurred_at < cutoff",
      "cutoff-exact and newer rows survive",
      "at most 1,000 rows (`PRUNE_DELETE_BATCH_SIZE = 1000`)",
      "up to 100 batches per table per pass (`PRUNE_DELETE_MAX_BATCHES = 100`)",
      "full final batch pages once via `scheduled.failing@model:prune`",
      "older rows may remain until a later pass",
      "../src/db/admin-schema.ts",
      "../src/hotzones/board-log.ts",
      "../src/jobs/constants.ts",
      "../src/jobs/cron.ts",
      "../src/jobs/worker.ts",
      "../src/jobs/postgres.ts",
      "../test/prune.test.ts",
    ]) {
      expect(row, `board-view row must pin: ${claim}`).toContain(claim);
    }
  });

  it("pins the board-view writer and scheduled prune paths without duplicating prune proofs", () => {
    for (const [path, call] of [
      ["src/hotzones/routes.tsx", "await recordBoardView("],
      [
        "src/leaderboards/routes.tsx",
        'await recordBoardView(db, entry, undefined, c.get("requestId")).catch(() => {});',
      ],
      [
        "src/kit-hotzones.ts",
        "await (args.recordBoardViewFn ?? recordBoardView)(db, opts, undefined, args.requestId)",
      ],
      [
        "web/src/hooks.server.ts",
        "recordQueuedBoardView(event.locals, response.status, recordBoardView)",
      ],
      ["src/hotzones/board-log.ts", "await tx.insert(boardViewLogs).values({"],
      ["src/hotzones/board-log.ts", "if (!queued || status !== 200) return;"],
      ["src/leaderboards/routes.tsx", "if (!view || c.res.status !== 200) return;"],
      ["src/jobs/worker.ts", "jobUniqueLocks: dispatchPruneStores.jobUniqueLocks"],
      [
        "src/jobs/worker.ts",
        '...pgPruneStores(db, { reviewRetention: env.GAME_REVIEWS_ENABLED === "true" }),',
      ],
      ["src/jobs/worker.ts", "v12EffectiveAt: V12_EFFECTIVE_AT,"],
      // The cap page fires only after the flight commits: the scheduled
      // prune reports the cap without paging inside the transaction, and the
      // handler pages post-commit so a commit failure cannot leave a cap page
      // muting the real failure page.
      ["src/jobs/worker.ts", "reportCap: (capped) => {"],
      ["src/jobs/worker.ts", 'alertScheduledFailing("model:prune", new PruneBatchCapError())'],
    ] as const) {
      expect(read(path), `board-view call path: ${path}`).toContain(call);
    }
    const cron = read("src/jobs/cron.ts");
    expect(cron).toContain(
      'if (cron === PRUNE_CRON) return flight("model:prune", async (db) => void (await jobs.prune(db)));',
    );
    expect(cron).toContain(
      "drainPruneTable(\n      (c) => stores.boardViews.pruneOlderThan(c),\n      v12PruneCutoff(now, cutoff(now, BOARD_VIEW_LOG_RETENTION_DAYS), 25, opts?.v12EffectiveAt),",
    );
    expect(cron).toContain('["boardViews", boardViews.capped]');
    expect(cron).toContain('alertScheduledFailing("model:prune", new PruneBatchCapError())');
    expect(normalizeSqlWindow(read("src/jobs/postgres.ts"))).toContain(
      "delete from board_view_logs where id in ( select id from board_view_logs where occurred_at < ${cutoff} order by id limit ${PRUNE_DELETE_BATCH_SIZE} ) returning 1",
    );
    const proof = read("test/prune.test.ts");
    for (const name of [
      "prunes each table by age, sweeps expired sessions, and re-runs clean",
      "drains a multi-batch backlog in one pass and sums the counts",
      "stops at the per-table batch cap and pages once for the pass",
      "each age-pruned statement obeys its per-statement batch bound",
    ]) {
      expect(proof, `existing prune proof: ${name}`).toContain(`it("${name}"`);
    }
  });

  it("publishes one row per queue/lock table with window, mechanism, and proof", () => {
    const doc = read("docs/retention-ledger.md");
    for (const table of ["queue_jobs", "queue_failed_jobs", "job_unique_locks"]) {
      expect(doc, `ledger must row ${table}`).toContain(table);
    }
    expect(doc).toContain("No age prune by design");
    expect(doc).toContain("No sweep");
    expect(doc).toContain("pgQueueLedger");
    expect(doc).toContain("library-only");
    expect(doc).toContain("discardFailedJob");
    expect(doc).toContain("listFailedJobs");
    expect(doc).toContain("queue-redrive-runbook.md");
    expect(doc).toContain("uniqueForSeconds = 300");
    expect(doc).toContain("pgUniqueLock");
    expect(doc).toContain("src/jobs/consumer.ts");
    expect(doc).toContain("src/jobs/sync-event.ts");
    // Accurate bounds: orphans outlive message lifetime; TTL bounds lease
    // validity, the daily sweep bounds row lifetime.
    expect(doc).not.toContain("settles every message");
    expect(doc).toContain("orphaned rows");
    expect(doc).toContain("reviewed operator correction");
    expect(doc).toContain("runbook.md#queue-containment-drain-and-failed-job-replay");
    expect(doc).toContain("pgPruneStores().jobUniqueLocks.sweepExpired(now)");
    expect(doc).toContain("expires_at <= now");
    expect(doc).toContain("live leases stay");
    expect(doc).toContain("`jobUniqueLocks` in `cappedTables`");
    expect(doc).toContain("src/jobs/cron.ts");
    expect(doc).not.toContain("until the next acquire of the same key");
    expect(doc).not.toContain("unbounded for keys never re-dispatched");
    expect(doc).not.toContain("(no sweeper)");
  });

  it("publishes the sync-attempt lifecycle: writers, readers, and no age prune", () => {
    const fields = Object.values(getTableColumns(eventSyncAttempts)).map((column) => column.name);
    expect(fields).toEqual([
      "idempotency_key",
      "event_id",
      "revision",
      "action",
      "payload",
      "mirrored_at",
      "state",
      "request_attempts",
      "claim_started_at",
      "next_attempt_at",
      "terminal_reason",
    ]);
    const rows = read("docs/retention-ledger.md")
      .split("\n")
      .filter((line) => /^\| `event_sync_attempts`(?:\s|\|)/.test(line));
    expect(rows, "one dedicated sync-attempt row").toHaveLength(1);
    const row = rows[0]!;
    for (const claim of [
      "`event_sync_attempts` (`public`, Drizzle `eventSyncAttempts`)",
      "No age window in code",
      "retained indefinitely",
      "late redelivery cannot replay edits",
      "ON DELETE cascade",
      "no app path deletes events",
      "Sole writer is `pgEventStore`",
      "`prepareSync`",
      "`claimSync`",
      "`deferSync`",
      "`completeSync`",
      "`failSync`",
      "`noteTerminalIntent`",
      "`terminal_reason`",
      "`claim_started_at`",
      "`event_sync_attempts_pending_idx`",
      "`obsolete`",
      "`needsSync`",
      "`pendingSync`",
      "`hasFailedSync`",
      "`stale_keys`",
      "`failed_sync`",
      "`pending_sync`",
      "No prune store exists",
      "`PruneStores`",
      "`pruneModelTables`",
      "six age-pruned tables plus the session and lock sweeps",
      "no retention-days constant names sync attempts",
      "only in test fixtures as cleanup",
      "../drizzle/1020_event-sync-revisions.sql",
      "../src/db/admin-schema.ts",
      "../src/jobs/events.ts",
      "../src/jobs/cron.ts",
      "../src/jobs/postgres.ts",
      "../src/admin/source-evidence.ts",
      "runbook.md#queue-containment-drain-and-failed-job-replay",
    ]) {
      expect(row, `sync-attempt row must pin: ${claim}`).toContain(claim);
    }
    const scope = read("docs/retention-ledger.md")
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(scope.some((line) => line.includes("`event_sync_attempts`"))).toBe(true);
    expect(read("docs/retention-ledger.md")).not.toContain("documented in a later slice");
  });

  it("publishes the web_oauth_journeys row: 10-minute TTL with bounded request-path sweep", () => {
    expect(OAUTH_JOURNEY_TTL_SECONDS).toBe(600);
    expect(OAUTH_JOURNEY_SWEEP_BATCH_SIZE).toBe(1000);
    const lines = read("docs/retention-ledger.md").split("\n");
    const rows = lines.filter((line) => /^\| `web_oauth_journeys`(?:\s|\|)/.test(line));
    expect(rows, "one dedicated web_oauth_journeys row").toHaveLength(1);
    // The row must render inside the GFM table: no blank line may sit between
    // table rows, or the row drops out as a literal pipe paragraph.
    const idx = lines.findIndex((line) => /^\| `web_oauth_journeys`(?:\s|\|)/.test(line));
    expect(idx).toBeGreaterThan(0);
    expect(lines[idx - 1]!.trim()).not.toBe("");
    expect(lines[idx - 1]!.startsWith("| ")).toBe(true);
    const row = rows[0]!;
    for (const claim of [
      "`web_oauth_journeys`",
      "10-minute TTL",
      "OAUTH_JOURNEY_TTL_SECONDS = 600",
      "issue()` sets `expires_at = now() + 600 seconds`",
      "10 minutes is an age cutoff, not a deletion timer",
      "Cleanup is lazy and path-dependent",
      "expired rows can linger on a quiet site",
      "until a later auth or join start",
      "never deletes on consume",
      "No daily prune",
      "pruneModelTables",
      "GET /auth/discord",
      "GET /join/discord",
      "sweepExpired",
      "inline before `issue()`",
      "OAUTH_JOURNEY_SWEEP_BATCH_SIZE = 1000",
      "for update skip locked",
      "expires_at <= now()",
      "across repeated starts",
      "src/oauth-journeys.ts",
      "drizzle/1022_web-sessions-oauth-journeys.sql",
      "src/db/schema.ts",
      "src/auth/discord-login.ts",
      "src/join/route-start.ts",
    ]) {
      expect(row, `journey row must pin: ${claim}`).toContain(claim);
    }
    // The proof cites the whole journey module, not a line range that goes
    // stale when lines above the store shift.
    expect(row).not.toContain("src/oauth-journeys.ts:6-13");
    // Mechanism pins: the bounded sweep lives in the journey store, the
    // request paths run it inline, and the daily prune never mentions it.
    const journeys = read("src/oauth-journeys.ts");
    expect(journeys).toContain("OAUTH_JOURNEY_TTL_SECONDS = 600");
    expect(journeys).toContain("OAUTH_JOURNEY_SWEEP_BATCH_SIZE = 1000");
    expect(normalizeSqlWindow(journeys)).toContain(
      "delete from web_oauth_journeys where state_hash in ( select state_hash from web_oauth_journeys where expires_at <= now() order by expires_at, state_hash limit ${OAUTH_JOURNEY_SWEEP_BATCH_SIZE} for update skip locked ) returning state_hash",
    );
    // The issue window is part of the documented mechanism too: expiry comes
    // from the TTL constant, never a literal.
    expect(normalizeSqlWindow(journeys)).toContain(
      "insert into web_oauth_journeys (state_hash, flow, expires_at) values (${stateHash}, ${flow}, now() + ${OAUTH_JOURNEY_TTL_SECONDS} * interval '1 second')",
    );
    expect(read("drizzle/1022_web-sessions-oauth-journeys.sql")).toContain(
      'CREATE TABLE IF NOT EXISTS "web_oauth_journeys"',
    );
    // Both starts sweep inline before issue() inside their own start handler:
    // a swap that still contains both strings must fail here.
    for (const [path, route, flow] of [
      ["src/auth/discord-login.ts", "export async function startDiscordLogin(", "auth"],
      ["src/join/route-start.ts", "export async function startDiscordJoin(", "join"],
    ] as const) {
      const body = read(path);
      const start = body.indexOf(route);
      expect(start, `${path} start route`).toBeGreaterThanOrEqual(0);
      const nextRoute = body.indexOf('app.get("', start + route.length);
      const slice = nextRoute === -1 ? body.slice(start) : body.slice(start, nextRoute);
      const sweep = slice.indexOf("await store.journeys.sweepExpired();");
      const issue = slice.indexOf(`await store.journeys.issue(await hashToken(state), "${flow}")`);
      expect(sweep, `${path} sweeps in the start handler`).toBeGreaterThanOrEqual(0);
      expect(issue, `${path} issues in the start handler`).toBeGreaterThanOrEqual(0);
      expect(sweep, `${path} sweeps before issuing`).toBeLessThan(issue);
    }
    expect(read("src/jobs/cron.ts")).not.toContain("web_oauth_journeys");
    expect(read("src/jobs/postgres.ts")).not.toContain("web_oauth_journeys");
    // Negative control: an invented row name pins nothing.
    const invented = read("docs/retention-ledger.md")
      .split("\n")
      .filter((line) => /^\| `web_oauth_journeys_invented`(?:\s|\|)/.test(line));
    expect(invented, "invented journey row must fail the pin").toHaveLength(0);
  });
});

describe("retention ledger agent-event rows (L8a)", () => {
  it("pins the agent-event prune windows (read-only)", () => {
    expect(AGENT_EVENT_AUDIT_RETENTION_DAYS).toBe(90);
    expect(IDEMPOTENCY_KEY_RETENTION_DAYS).toBe(90);
  });

  it("publishes one row per agent-event table with window, mechanism, and proof", () => {
    const doc = read("docs/retention-ledger.md");
    for (const table of [
      "agent_events",
      "agent_event_grants",
      "agent_event_hits",
      "agent_event_audits",
      "agent_event_idempotency_keys",
    ]) {
      expect(doc, `ledger must row ${table}`).toContain(table);
    }
    const rows = doc.split("\n").filter((line) => line.startsWith("| `agent_"));
    expect(rows, "one dedicated row per agent-event table").toHaveLength(5);
    // Contiguity: no blank line may separate the agent rows from the
    // board_view_logs row — a blank line ends the GFM table and the rows
    // would render as raw pipe text outside it.
    const lines = doc.split("\n");
    const boardIdx = lines.findIndex((line) => line.startsWith("| `board_view_logs`"));
    expect(boardIdx, "board_view_logs row precedes the agent rows").toBeGreaterThanOrEqual(0);
    expect(lines.slice(boardIdx + 1, boardIdx + 6)).toEqual(rows);
    for (const claim of [
      "AGENT_EVENT_AUDIT_RETENTION_DAYS = 90",
      "IDEMPOTENCY_KEY_RETENTION_DAYS = 90",
      "No prune by design",
      "never by deletion",
      "5-minute rolling",
      "60-second budget",
      "literal windows in code",
      "pruneAgentEventHits",
      "separate transaction",
      "without explicit row locks",
      "try-advisory transaction lock",
      "1 ms lock timeout",
      "Shield lock-contention 503s do not run cleanup",
      "order by at, id limit 1000",
      "src/agent-events/prune-hits.ts",
      "retired by `drizzle/1019_shared-agent-events.sql`",
      'DROP TABLE "agent_events"',
      "no `agentEvents` export",
      "ON DELETE cascade",
      "ON DELETE SET NULL",
      "append-only trigger (`drizzle/1018`)",
      "2160 hours",
      "cutoff-exact rows survive",
      "at most 1,000 rows",
      "up to 100 batches per pass",
      "checkGrant",
      "grant_expired",
      "grant_disabled",
      "src/agent-events/grants.ts",
      "src/agent-events/shield.ts",
      "src/agent-events/rate-limit.ts",
      "src/agent-events/audit.ts",
      "bin/import/audit.mjs",
      "../drizzle/0001_agent-events.sql",
      "../drizzle/1008_agent-event-idempotency-prune-idx.sql",
      "../drizzle/1019_shared-agent-events.sql",
      "../drizzle/1023_agent-event-audits-prune-idx.sql",
      "../src/db/schema.ts",
      "../src/jobs/cron.ts",
      "../src/jobs/postgres.ts",
    ]) {
      expect(doc, `agent-event ledger must pin: ${claim}`).toContain(claim);
    }
  });

  it("states each agent-event window without inventing a deletion deadline", () => {
    const line = (prefix: string): string => {
      const row = read("docs/retention-ledger.md")
        .split("\n")
        .find((l) => l.startsWith(prefix));
      expect(row, `ledger must row ${prefix}`).toBeDefined();
      return row!;
    };
    // Retired table: no window at all, surviving rows live on as events rows.
    expect(line("| `agent_events` ")).toMatch(/no longer exists/i);
    expect(line("| `agent_events` ")).toMatch(/live on as `events` rows/i);
    // Grants are credentials: expiry/disability rejects admission, deletes nothing.
    expect(line("| `agent_event_grants`")).toMatch(/retain indefinitely/i);
    expect(line("| `agent_event_grants`")).toMatch(/no app path deletes a grant/i);
    // A grant with audit history cannot be deleted: the 1018 append-only
    // trigger refuses the ON DELETE SET NULL rewrite; the cascade only
    // applies when no audits remain.
    expect(line("| `agent_event_grants`")).toMatch(/while any.*audit.*refuses the deletion/i);
    expect(line("| `agent_event_grants`")).toMatch(
      /only a grant with no remaining audits could cascade/i,
    );
    expect(line("| `agent_event_grants`")).toContain("bin/import/audit.mjs");
    // Hits mirror the throttle row: the cutoff is an age, not a timer.
    expect(line("| `agent_event_hits`")).toMatch(/an age cutoff, not a deletion timer/i);
    expect(line("| `agent_event_hits`")).toMatch(
      /linger on a quiet or contended ingress until a later successful cleanup/i,
    );
    // Age-pruned pair: cutoff-exact rows survive both.
    expect(line("| `agent_event_audits`")).toMatch(/cutoff-exact rows survive/i);
    expect(line("| `agent_event_idempotency_keys`")).toMatch(/cutoff-exact rows survive/i);
    expect(line("| `agent_event_idempotency_keys`")).toMatch(/never deleted by the request path/i);
    // Runtime writer plus the legacy import writer — never a sole-writer claim.
    expect(line("| `agent_event_audits`")).toMatch(/runtime writer/i);
    expect(line("| `agent_event_audits`")).toContain("bin/import/audit.mjs");
    expect(line("| `agent_event_audits`")).not.toMatch(/sole writer/i);
    expect(line("| `agent_event_idempotency_keys`")).toContain("bin/import/audit.mjs");
  });

  it("negative control: an invented row fails the pin", () => {
    // Proves the row-presence pins above are not vacuous: a table that was
    // never published must have no row and no mention.
    const doc = read("docs/retention-ledger.md");
    for (const invented of ["agent_event_merkle_roots", "agent_event_receipts"]) {
      expect(doc, `invented table must stay unpublished: ${invented}`).not.toContain(invented);
      const rows = doc.split("\n").filter((line) => line.startsWith(`| \`${invented}\``));
      expect(rows, `invented table must have no row: ${invented}`).toHaveLength(0);
    }
  });

  it("pruneModelTables age-prunes agent audits and idempotency keys at the 90-day cutoff", async () => {
    const now = new Date("2026-09-30T00:00:00Z");
    const tables = {
      agentEventAudits: memTable(),
      accessLog: memTable(),
      joinAttempts: memTable(),
      idempotencyKeys: memTable(),
      searchLog: memTable(),
      boardViews: memTable(),
    };
    const stores = {
      ...tables,
      sessions: createMemorySessionStore(() => now.getTime()),
      jobUniqueLocks: {
        async sweepExpired(_now: Date): Promise<number> {
          return 0;
        },
      },
    } satisfies PruneStores;
    const old = new Date(now.getTime() - 91 * DAY);
    const edge = new Date(now.getTime() - 90 * DAY);
    const fresh = new Date(now.getTime() - DAY);
    tables.agentEventAudits.at.push(old, edge, fresh);
    tables.idempotencyKeys.at.push(old, edge, fresh);

    const counts = await pruneModelTables(stores, now);

    expect(counts.agentEventAudits).toBe(1);
    expect(counts.idempotencyKeys).toBe(1);
    expect(tables.agentEventAudits.at).toEqual([edge, fresh]);
    expect(tables.idempotencyKeys.at).toEqual([edge, fresh]);
    expect(tables.agentEventAudits.cutoffs).toEqual([edge, edge]);
    expect(tables.idempotencyKeys.cutoffs).toEqual([edge, edge]);
  });

  it("pins the agent audit and idempotency prune wiring without duplicating prune proofs", () => {
    const cron = read("src/jobs/cron.ts");
    expect(cron).toContain("(c) => stores.agentEventAudits.pruneOlderThan(c),");
    expect(cron).toContain("cutoff(now, AGENT_EVENT_AUDIT_RETENTION_DAYS),");
    expect(cron).toContain("(c) => stores.idempotencyKeys.pruneOlderThan(c),");
    expect(cron).toContain("cutoff(now, IDEMPOTENCY_KEY_RETENTION_DAYS),");
    expect(cron).toContain('["agentEventAudits", agentEventAudits.capped]');
    expect(cron).toContain('["idempotencyKeys", idempotencyKeys.capped]');
    const pg = normalizeSqlWindow(read("src/jobs/postgres.ts"));
    // Scoped tables prune without explicit row locks: a held row cancels the
    // bounded statement instead of skipping past it. These exact pins keep
    // the age, cap, and both-clock guards, and fail if SKIP LOCKED returns.
    expect(pg).toContain(
      "delete from agent_event_audits where id in ( select id from agent_event_audits where created_at < ${cutoff} and created_at < clock_timestamp() - interval '2160 hours' order by id limit ${PRUNE_DELETE_BATCH_SIZE} ) returning 1",
    );
    expect(pg).toContain(
      "delete from agent_event_idempotency_keys where id in ( select id from agent_event_idempotency_keys where created_at < ${cutoff} order by id limit ${PRUNE_DELETE_BATCH_SIZE} ) returning 1",
    );
    // Sole audit writer is insert-only; dispatch reads the trail, postgres only prunes.
    expect(read("src/agent-events/audit.ts")).toContain("INSERT INTO agent_event_audits");
    // Repo-wide: only the prune store may delete audit or idempotency rows,
    // so the request path can never widen into a drain.
    for (const table of ["agent_event_audits", "agent_event_idempotency_keys"]) {
      const offenders = listTsFiles(join(root, "src")).filter((file) => {
        if (file.endsWith("src/jobs/postgres.ts")) return false;
        return deleteWindows(readFileSync(file, "utf8"), table).length > 0;
      });
      expect(offenders, `only postgres.ts may delete ${table}: ${offenders.join(", ")}`).toEqual(
        [],
      );
    }
    // Retired table: no Drizzle export, dropped by 1019, content carried by events.
    expect(read("src/db/schema.ts")).not.toContain("agentEvents");
    expect(read("drizzle/1019_shared-agent-events.sql")).toContain('DROP TABLE "agent_events"');
    expect(read("drizzle/1019_shared-agent-events.sql")).toContain(
      'ALTER TABLE "events" ADD COLUMN "agent_grant_id"',
    );
    const proof = read("test/prune.test.ts");
    for (const name of [
      "deletes only rows older than each cutoff; cutoff-exact rows survive",
      "audit pruning skips only rows inside the worker/database clock-skew window",
    ]) {
      expect(proof, `existing prune proof: ${name}`).toContain(`it("${name}"`);
    }
  });

  it("agent grants have no prune: expiry enforced at admission, no src delete", () => {
    // Repo-wide: no src file may delete a grant row; expiry/disability
    // rejects admission instead (403), never deletes.
    const offenders: string[] = [];
    for (const file of listTsFiles(join(root, "src"))) {
      const body = readFileSync(file, "utf8");
      if (deleteWindows(body, "agent_event_grants").length > 0) offenders.push(file);
    }
    expect(offenders, `no src file may delete agent_event_grants: ${offenders.join(", ")}`).toEqual(
      [],
    );
    const grants = read("src/agent-events/grants.ts");
    expect(grants).toContain("grant_expired");
    expect(grants).toContain("grant_disabled");
    expect(grants).toContain("expires_at_ms <= Date.now()");
    expect(read("src/db/schema.ts")).toContain('"agent_event_grants"');
    expect(read("drizzle/0001_agent-events.sql")).toContain('CREATE TABLE "agent_event_grants"');
  });

  it("agent hits prune lazily on the shield and rate-limit paths", () => {
    // One shared bounded oldest-first cleanup, called after admission —
    // never inline in a verdict transaction and never under a bucket lock.
    const cleanup = read("src/agent-events/prune-hits.ts");
    const windows = deleteWindows(cleanup, "agent_event_hits").map(normalizeSqlWindow);
    expect(windows).toEqual([
      "delete from agent_event_hits where id in ( select id from agent_event_hits where at < now() - interval '5 minutes' order by at, id limit ${PRUNE_BATCH_SIZE} )",
    ]);
    // No explicit row locks on the scoped hit table: a held row defers the
    // batch via the 1 ms lock timeout instead of skipping past it.
    for (const banned of ["for update", "for no key update", "for share", "for key share"]) {
      expect(
        windows[0]!.toLowerCase(),
        `shared cleanup must not take row locks: ${banned}`,
      ).not.toContain(banned);
    }
    expect(cleanup, "shared cleanup cap").toContain("PRUNE_BATCH_SIZE = 1000");
    expect(cleanup, "shared cleanup lock bound").toContain("PRUNE_LOCK_TIMEOUT_MS = 1");
    expect(cleanup, "shared cleanup lock bound").toContain("SET LOCAL lock_timeout");
    expect(cleanup, "shared cleanup single-flight").toContain("pg_try_advisory_xact_lock");
    expect(cleanup, "shared cleanup separate transaction").toContain(
      "await sql.begin(async (tx) => {",
    );
    // Housekeeping must never flip a decided verdict: the cleanup swallows
    // every failure instead of raising.
    expect(cleanup, "shared cleanup never raises").not.toContain("throw");
    // Both admission paths call the shared cleanup after deciding, and the
    // shield's lock-contention 503 path never does.
    for (const path of ["src/agent-events/shield.ts", "src/agent-events/rate-limit.ts"]) {
      expect(read(path), `${path} cleanup import`).toContain(
        'import { pruneAgentEventHits } from "./prune-hits";',
      );
    }
    const shield = read("src/agent-events/shield.ts");
    expect(shield.match(/await pruneAgentEventHits\(sql\);/g)).toHaveLength(1);
    const shieldCall = shield.indexOf("await pruneAgentEventHits(sql);");
    expect(shieldCall).toBeGreaterThan(shield.indexOf("INSERT INTO agent_event_hits"));
    expect(shieldCall).toBeLessThan(shield.indexOf("} catch (err) {"));
    const limiter = read("src/agent-events/rate-limit.ts");
    expect(limiter.match(/await pruneAgentEventHits\(sql\);/g)).toHaveLength(2);
    const busyCall = limiter.indexOf("await pruneAgentEventHits(sql);");
    expect(busyCall).toBeGreaterThan(limiter.indexOf("} catch (err) {"));
    expect(busyCall).toBeLessThan(limiter.indexOf("return busyEnvelope"));
    const verdictCall = limiter.indexOf("await pruneAgentEventHits(sql);", busyCall + 1);
    expect(verdictCall).toBeGreaterThan(limiter.indexOf("return busyEnvelope"));
    expect(verdictCall).toBeLessThan(limiter.indexOf("return verdict;"));
    // Repo-wide: only the shared cleanup may delete hit rows, so neither
    // admission path can widen back into an inline drain.
    const offenders = listTsFiles(join(root, "src")).filter((file) => {
      if (file.endsWith("src/agent-events/prune-hits.ts")) return false;
      return deleteWindows(readFileSync(file, "utf8"), "agent_event_hits").length > 0;
    });
    expect(
      offenders,
      `only prune-hits may delete agent_event_hits: ${offenders.join(", ")}`,
    ).toEqual([]);
    // Budget is the rows in the last 60 s; five minutes is the prune age.
    // The budget stays on both admission paths (the verdict boundary); the
    // age and bound live in the shared cleanup.
    for (const path of ["src/agent-events/shield.ts", "src/agent-events/rate-limit.ts"]) {
      const body = read(path);
      expect(body, `${path} budget`).toContain("at > now() - interval '60 seconds'");
      expect(body, `${path} no inline hit age`).not.toContain("at < now() - interval '5 minutes'");
    }
    expect(cleanup, "shared cleanup prune age").toContain("at < now() - interval '5 minutes'");
    expect(cleanup, "shared cleanup bound").toContain("order by at, id limit ${PRUNE_BATCH_SIZE}");
    // Live proofs stay in the behavior suites; this pin only wires them.
    const limiterProof = read("test/agent-events-inner-limiter-prune.test.ts");
    for (const name of [
      "prunes expired rows on a refused call and keeps fresh rows",
      "drains an expired backlog over refused-only calls, capped at 1000 per pass",
      "caps the admitted call's prune at 1000 rows per pass",
      "does not stall admission on an unrelated locked expired row",
    ]) {
      expect(limiterProof, `existing limiter proof: ${name}`).toContain(`it("${name}"`);
    }
    expect(
      read("test/agent-events-prune-contention-acceptance.test.ts"),
      "existing shield lazy-cleanup proof",
    ).toContain(
      `it("shield-only refusals drain capped oldest-first batches without authenticating"`,
    );
  });
});

describe("retention ledger mechanisms (memory, no DB)", () => {
  it("pruneModelTables age-prunes access logs and join attempts at the 90-day cutoff", async () => {
    const now = new Date("2026-09-30T00:00:00Z");
    const tables = {
      agentEventAudits: memTable(),
      accessLog: memTable(),
      joinAttempts: memTable(),
      idempotencyKeys: memTable(),
      searchLog: memTable(),
      boardViews: memTable(),
    };
    const stores = {
      ...tables,
      sessions: createMemorySessionStore(() => now.getTime()),
      jobUniqueLocks: {
        async sweepExpired(_now: Date): Promise<number> {
          return 0;
        },
      },
    } satisfies PruneStores;
    const old = new Date(now.getTime() - 91 * DAY);
    const edge = new Date(now.getTime() - 90 * DAY);
    const fresh = new Date(now.getTime() - DAY);
    tables.accessLog.at.push(old, edge, fresh);
    tables.joinAttempts.at.push(old, edge, fresh);

    const counts = await pruneModelTables(stores, now);

    expect(counts.accessLog).toBe(1);
    expect(counts.joinAttempts).toBe(1);
    expect(tables.accessLog.at).toEqual([edge, fresh]);
    expect(tables.joinAttempts.at).toEqual([edge, fresh]);
    // Two calls each with the identical cutoff: the short first batch is not
    // drained proof (a SKIP LOCKED window can hide unvisited rows), so the
    // pass runs one empty proving batch before reporting uncapped.
    expect(tables.accessLog.cutoffs).toEqual([edge, edge]);
    expect(tables.joinAttempts.cutoffs).toEqual([edge, edge]);
  });

  it("session sweep removes expired and exactly-now rows, keeps live ones", async () => {
    const now = new Date("2026-09-30T00:00:00Z");
    const sessions = createMemorySessionStore(() => now.getTime());
    const row = (expiresAt: Date, tokenHash: string) => ({
      tokenHash,
      userId: "42",
      username: "r",
      avatar: null,
      member: true,
      moderator: false,
      expiresAt,
    });
    await sessions.create(row(new Date(now.getTime() - 1000), "old"));
    await sessions.create(row(new Date(now.getTime()), "edge"));
    await sessions.create(row(new Date(now.getTime() + 3600_000), "live"));
    expect(await sessions.sweepExpired(now)).toBe(2);
    expect(await sessions.get("old")).toBeNull();
    expect(await sessions.get("edge")).toBeNull();
    expect(await sessions.get("live")).not.toBeNull();
  });

  it("pins the throttle rolling prune to the 5-minute shared constant", () => {
    const rsvp = read("src/events/rsvp.ts");
    expect(rsvp).toContain("async function pruneThrottle");
    // Full predicate: a 500-minute window or a flipped `at >` stops matching.
    expect(rsvp).toContain(
      "where at < clock_timestamp() - make_interval(mins => ${THROTTLE_COUNTER_RETENTION_MINUTES})",
    );
    const throttle = read("src/http/throttle.ts");
    expect(throttle).toContain("THROTTLE_COUNTER_RETENTION_MINUTES = 5");
    expect(throttle).toContain(
      "WHERE at < now() - make_interval(mins => ${THROTTLE_COUNTER_RETENTION_MINUTES})",
    );
    // Bounded oldest-first batch, off the admission path.
    expect(throttle).toContain("ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED");
    expect(throttle).toContain(
      "DELETE FROM web_throttle_hits USING (SELECT id FROM web_throttle_hits",
    );
    const doc = read("docs/member-erasure.md");
    expect(doc).toContain("THROTTLE_COUNTER_RETENTION_MINUTES = 5");
  });

  it("permits only the bounded game-review decision prune on activity_log", () => {
    const docs = read("docs/member-erasure.md");
    expect(docs).toContain("activity_log");
    expect(docs).toContain("retained indefinitely per CISO decision");
    expect(docs).toContain("three-year cutoff for `admin.game-reviews.decide`");
    const deletes = listTsFiles(join(root, "src")).flatMap((file) =>
      deleteWindows(readFileSync(file, "utf8"), "activity_log").map((statement) => ({
        file,
        statement,
      })),
    );
    expect(deletes).toEqual([]);
    expect(read("src/jobs/postgres.ts")).toContain(
      "select prune_game_review_decisions(${cutoff}::timestamptz) as count",
    );
    const migration = read("drizzle/1054_game-review-decision-retention.sql");
    expect(migration).toContain("WHERE description = 'admin.game-reviews.decide'");
    expect(migration).toContain("interval '36 months'");
    expect(migration).toContain("FROM PUBLIC;");
  });

  it("sync attempts have no age prune: no constant, no store, no src delete", () => {
    // No retention-days constant names sync attempts; every named window is 90 days elsewhere.
    expect(read("src/jobs/constants.ts")).not.toMatch(
      /sync.?attempt.*retention|retention.*sync.?attempt/i,
    );
    // The prune wiring never mentions the attempts table: six age-pruned
    // stores plus the session and lock sweeps, and sync attempts is not among them.
    expect(read("src/jobs/cron.ts")).not.toContain("event_sync_attempts");
    expect(read("src/jobs/postgres.ts")).not.toContain("event_sync_attempts");
    const pruned = [
      "agentEventAudits",
      "accessLog",
      "joinAttempts",
      "idempotencyKeys",
      "searchLog",
      "boardViews",
    ];
    for (const store of pruned) {
      expect(read("src/jobs/cron.ts"), `prune must still drain ${store}`).toContain(
        `(c) => stores.${store}.pruneOlderThan(c),`,
      );
    }
    expect(read("src/jobs/cron.ts")).toContain("(d) => stores.sessions.sweepExpired(d), now");
    expect(read("src/jobs/cron.ts")).toContain(
      "const locks = stores.jobUniqueLocks ?? { sweepExpired: async (_d: Date): Promise<number> => 0 };",
    );
    expect(read("src/jobs/cron.ts")).toContain("(d) => locks.sweepExpired(d), now");
    // Repo-wide: raw SQL deletes/truncates of the attempts table are forbidden
    // in src (test fixtures may delete for cleanup). Updates are lifecycle
    // transitions, not retention deletes, and stay allowed.
    const offenders: string[] = [];
    for (const file of listTsFiles(join(root, "src"))) {
      const body = readFileSync(file, "utf8");
      if (deleteWindows(body, "event_sync_attempts").length > 0) offenders.push(file);
    }
    expect(
      offenders,
      `no src file may delete event_sync_attempts: ${offenders.join(", ")}`,
    ).toEqual([]);
  });

  it("pins the sync-attempt writers, pending index, schema, and readers", () => {
    // Only the event and reconciliation stores may write attempt rows, in
    // raw SQL today or the Drizzle table-object form tomorrow.
    const writers = listTsFiles(join(root, "src")).filter((file) =>
      writesSyncAttempts(readFileSync(file, "utf8")),
    );
    expect(writers.map((file) => file.replace(root, "").replace(/^\/+/, ""))).toEqual([
      "src/jobs/events.ts",
      "src/jobs/reconciliation.ts",
    ]);
    const reconciliation = read("src/jobs/reconciliation.ts");
    expect(reconciliation).toContain("set terminal_reason = ${SYNC_RECONCILIATION_MARKER}");
    const store = read("src/jobs/events.ts");
    expect(store).toContain("insert into event_sync_attempts");
    expect(store).toContain("update event_sync_attempts set state = 'succeeded'");
    expect(store).toContain("update event_sync_attempts set state = 'failed'");
    expect(store).toContain(
      "request_attempts = a.request_attempts + case when candidate.obsolete then 0 else 1 end",
    );
    expect(store).toContain("update event_sync_attempts set next_attempt_at = ${nextAttemptAt}");
    // One pending row per event: the partial unique index fences retries.
    expect(read("src/db/admin-schema.ts")).toContain(
      'uniqueIndex("event_sync_attempts_pending_idx")',
    );
    expect(read("drizzle/1020_event-sync-revisions.sql")).toContain(
      'CREATE TABLE "event_sync_attempts"',
    );
    expect(read("drizzle/1020_event-sync-revisions.sql")).toContain("ON DELETE cascade");
    // Readers: recovery/eligibility checks plus the admin evidence verifier.
    for (const probe of ["needsSync", "staleEventKeys", "pendingSync", "hasFailedSync"]) {
      expect(store, `event store must read via ${probe}`).toContain(probe);
    }
    const evidence = read("src/admin/source-evidence.ts");
    expect(evidence).toContain("from event_sync_attempts");
    expect(evidence).toContain('statement: "pending_sync"');
    expect(evidence).toContain('statement: "failed_sync"');
    expect(evidence).toContain('statement: "stale_keys"');
  });

  it("flags Drizzle table-object writes to sync attempts, not reads or deletes", () => {
    // A future db.insert(eventSyncAttempts)/db.update(eventSyncAttempts) in
    // any src module must join the sole-writer set above; reads and deletes
    // belong to the reader pins and the deleteWindows scanner instead.
    for (const body of [
      "await db.insert(eventSyncAttempts).values({ eventId })",
      "await db.insert(schema.eventSyncAttempts).values({ eventId })",
      "await db.update(eventSyncAttempts).set({ state: 'failed' })",
      "await sql`insert into event_sync_attempts (event_id) values (${id})`",
      "await sql`update event_sync_attempts set state = 'failed'`",
    ])
      expect(writesSyncAttempts(body), `writer: ${body}`).toBe(true);
    for (const body of [
      "await db.select().from(eventSyncAttempts)",
      "await sql`select 1 from event_sync_attempts where state = 'pending'`",
      "await db.delete(eventSyncAttempts)",
      "await db.insert(queueJobs).values(job)",
    ])
      expect(writesSyncAttempts(body), `not a writer: ${body}`).toBe(false);
  });
});

describe("retention ledger queue mechanisms (no DB)", () => {
  it("detects SQL and Drizzle delete variants in source scans", () => {
    const cases: [string, string][] = [
      ["DELETE /* c */ FROM ONLY public.queue_jobs WHERE created_at < cutoff", "queue_jobs"],
      ["TRUNCATE TABLE other_table, queue_jobs", "queue_jobs"],
      ['DELETE FROM "public"."queue_failed_jobs" WHERE failed_at < cutoff', "queue_failed_jobs"],
      ["db.delete(schema.jobUniqueLocks)", "job_unique_locks"],
      ["import { queueJobs as q } from './schema'; db.delete(q)", "queue_jobs"],
      ["const q = schema.queueJobs; const q2 = q; db.delete(q2)", "queue_jobs"],
      ["db.delete(activityLog)", "activity_log"],
      // Drizzle sql-template with an interpolated table object (late-novel).
      ["db.execute(sql`delete from ${queueJobs} where available_at < ${cutoff}`)", "queue_jobs"],
      [
        "db.execute(sql`delete from ${queueFailedJobs} where failed_at < ${cutoff}`)",
        "queue_failed_jobs",
      ],
      [
        "db.execute(sql`delete from ${jobUniqueLocks} where expires_at < now()`)",
        "job_unique_locks",
      ],
      [
        "db.execute(sql`delete from ${schema.queueJobs} where available_at < ${cutoff}`)",
        "queue_jobs",
      ],
      ["sql`truncate table ${queueJobs}`", "queue_jobs"],
      ["const { queueJobs: jobs } = schema; db.delete(jobs)", "queue_jobs"],
      ["const { queueJobs: jobs } = schema; const q2 = jobs; db.delete(q2)", "queue_jobs"],
      // Agent-event table-object deletes ride the same symbol mapping.
      ["db.delete(agentEventAudits)", "agent_event_audits"],
      ["import { agentEventGrants as g } from './schema'; db.delete(g)", "agent_event_grants"],
      ["const h = schema.agentEventHits; db.delete(h)", "agent_event_hits"],
      [
        "db.execute(sql`delete from ${agentEventIdempotencyKeys} where created_at < ${cutoff}`)",
        "agent_event_idempotency_keys",
      ],
      // Sync-attempt table-object deletes ride the same symbol mapping.
      ["db.delete(eventSyncAttempts)", "event_sync_attempts"],
      ["import { eventSyncAttempts as a } from './schema'; db.delete(a)", "event_sync_attempts"],
      ["const t = schema.eventSyncAttempts; db.delete(t)", "event_sync_attempts"],
      ["db.execute(sql`delete from ${eventSyncAttempts} where id = ${id}`)", "event_sync_attempts"],
      [
        "db.execute(sql`delete from ${schema.eventSyncAttempts} where id = ${id}`)",
        "event_sync_attempts",
      ],
    ];
    for (const [body, table] of cases)
      expect(deleteWindows(body, table), `${table}: ${body}`).not.toEqual([]);
    expect(deleteWindows("insert into activity_log values (1)", "activity_log")).toEqual([]);
    expect(deleteWindows("select * from queue_jobs", "queue_jobs")).toEqual([]);
    // Inserts are the writer path, not deletes: they must not trip the scanner.
    expect(
      deleteWindows(
        "await db.insert(eventSyncAttempts).values({ eventId })",
        "event_sync_attempts",
      ),
    ).toEqual([]);
  });

  it("pins the .tsx directory walk: listTsFiles covers route/page modules", () => {
    // src carries 60 .tsx route/page modules; a .ts-only walk would miss a
    // prune planted in one of them (e.g. src/admin/routes.tsx).
    const srcFiles = listTsFiles(join(root, "src"));
    expect(
      srcFiles.some((f) => f.endsWith(".tsx")),
      "src must contain .tsx files",
    ).toBe(true);
    const tmp = mkdtempSync(join(tmpdir(), "ledger-tsx-"));
    try {
      mkdirSync(join(tmp, "nested"), { recursive: true });
      writeFileSync(join(tmp, "nested", "page.ts"), "export const x = 1;\n");
      writeFileSync(
        join(tmp, "nested", "routes.tsx"),
        "await sql`delete from queue_jobs where available_at < ${cutoff}`\n",
      );
      const found = listTsFiles(tmp);
      expect(
        found.some((f) => f.endsWith("routes.tsx")),
        "walk must return nested .tsx",
      ).toBe(true);
      const evil = readFileSync(join(tmp, "nested", "routes.tsx"), "utf8");
      expect(deleteWindows(evil, "queue_jobs")).not.toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("queue_jobs has no age-based delete: every delete is a job_id lifecycle transition", () => {
    // The decided behavior is no-sweep: an age predicate on queue_jobs would
    // undercount live depth. dequeued/failed settle by job_id instead.
    const postgresTs = read("src/jobs/postgres.ts");
    expect(postgresTs).toContain("No sweep");
    // Pin both complete lifecycle statements. Exact whole-window comparisons
    // reject additional predicates, not just age-based ones.
    const pgWindows = deleteWindows(postgresTs, "queue_jobs");
    expect(pgWindows.map(normalizeSqlWindow).sort()).toEqual(
      [
        "delete from queue_jobs where job_id = ${jobId}::uuid",
        "delete from queue_jobs where job_id = ${jobId}::uuid",
      ].sort(),
    );
    const offenders = listTsFiles(join(root, "src")).filter((file) => {
      if (file.endsWith("src/jobs/postgres.ts")) return false;
      return deleteWindows(readFileSync(file, "utf8"), "queue_jobs").length > 0;
    });
    expect(offenders, `only postgres.ts may delete queue_jobs: ${offenders.join(", ")}`).toEqual(
      [],
    );
    const consumer = read("src/jobs/consumer.ts");
    expect(consumer).toContain("deps.ledger.dequeued(jobId)");
    expect(consumer).toContain("deps.ledger.failed(jobId, body.kind, key,");
  });

  it("queue_failed_jobs leaves only through the one-row library discard", () => {
    const redrive = read("src/jobs/redrive.ts");
    // Pin the complete one-row statement, including its return clause, so
    // adding a second predicate cannot widen the discard into a drain.
    const redriveWindows = deleteWindows(redrive, "queue_failed_jobs");
    expect(redriveWindows.map(normalizeSqlWindow)).toEqual([
      "delete from queue_failed_jobs where id = ${failureId} returning 1",
    ]);
    // Repo-wide: only redrive.ts may delete a dead-letter row, so no
    // operational route can drain history. Redispatch leaves the row alone.
    const offenders: string[] = [];
    for (const file of listTsFiles(join(root, "src"))) {
      if (file.endsWith("src/jobs/redrive.ts")) continue;
      const body = readFileSync(file, "utf8");
      if (deleteWindows(body, "queue_failed_jobs").length > 0) offenders.push(file);
    }
    expect(
      offenders,
      `only redrive.ts may delete queue_failed_jobs: ${offenders.join(", ")}`,
    ).toEqual([]);
    const runbook = read("docs/queue-redrive-runbook.md");
    expect(runbook).toContain("never touched here");
    expect(runbook).toContain("only a later confirmed recovery discards");
    expect(runbook).toContain("library-only");
  });

  it("job_unique_locks are TTL leases with fenced release and an expiry sweep", () => {
    const postgresTs = read("src/jobs/postgres.ts");
    // Acquire wins only over expired rows; release compare-deletes by token.
    expect(postgresTs).toContain("where job_unique_locks.expires_at < clock_timestamp()");
    // Pin both complete statements: the daily expiry sweep plus the fenced
    // compare-delete. Appended predicates on the fenced delete would otherwise
    // turn it into a bulk sweep.
    const pgWindows = deleteWindows(postgresTs, "job_unique_locks");
    expect(pgWindows.map(normalizeSqlWindow)).toEqual([
      "delete from job_unique_locks where expires_at <= ${now} and expires_at <= clock_timestamp() and key in ( select key from job_unique_locks where expires_at <= ${now} and expires_at <= clock_timestamp() order by key limit ${PRUNE_DELETE_BATCH_SIZE} for update skip locked ) returning 1",
      "delete from job_unique_locks where key = ${key} and owner_token = ${leaseToken}::uuid",
    ]);
    // Repo-wide: postgres.ts is the sole delete site, not an exempt file.
    const offenders = listTsFiles(join(root, "src")).filter((file) => {
      if (file.endsWith("src/jobs/postgres.ts")) return false;
      return deleteWindows(readFileSync(file, "utf8"), "job_unique_locks").length > 0;
    });
    expect(
      offenders,
      `only postgres.ts may delete job_unique_locks: ${offenders.join(", ")}`,
    ).toEqual([]);
    // Dispatch holds the lease for exactly the pinned TTL; the consumer says
    // stuck rows self-heal through that TTL instead of a cleanup job.
    const dispatch = read("src/jobs/sync-event.ts");
    expect(dispatch).toContain("lock.acquire(key, SYNC_EVENT.uniqueForSeconds)");
    const consumer = read("src/jobs/consumer.ts");
    expect(consumer).toContain("self-heals via its TTL");
  });
});

// Live round-trips use a guarded disposable schema on agent-testdb or the
// explicitly allowed GitHub CI Postgres service.
describe.skipIf(!process.env.DATABASE_URL)("retention ledger (test Postgres)", () => {
  let fixture: JobsFixture | undefined;
  let sql: postgres.Sql;

  beforeAll(async () => {
    fixture = await createJobsFixture(process.env.DATABASE_URL!, { max: 4 });
    sql = fixture.client;
    const { migrate } = await import("../src/sessions");
    await migrate(sql as unknown as Parameters<typeof migrate>[0]);
  });
  afterAll(async () => {
    await fixture?.dispose();
  });

  it("prunes access logs and join attempts older than 90 days, keeps edge and fresh", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 91 * DAY);
    const edge = new Date(now.getTime() - 90 * DAY);
    const fresh = new Date(now.getTime() - DAY);

    await sql`insert into member_data_access_logs (viewer_discord_id, resource, action, subject_user_ids, subject_count, occurred_at)
      values ('1','members','view','["2"]',1,${old}),('1','members','view','["2"]',1,${edge}),('1','members','view','["2"]',1,${fresh})`;
    await sql`insert into join_attempts (outcome, source, request_id, discord_id, created_at)
      values ('added','site','ledger-r1','10',${old}),('added','site','ledger-r2','11',${edge}),('denied','site','ledger-r3','12',${fresh})`;

    const counts = await pruneModelTables(pgPruneStores(sql), now);
    expect(counts.accessLog).toBe(1);
    expect(counts.joinAttempts).toBe(1);

    const access = await sql<
      { occurred_at: Date }[]
    >`select occurred_at from member_data_access_logs order by id`;
    expect(access.map((r) => r.occurred_at.getTime())).toEqual([edge.getTime(), fresh.getTime()]);
    const joins = await sql<
      { request_id: string }[]
    >`select request_id from join_attempts where request_id in ('ledger-r1','ledger-r2','ledger-r3') order by id`;
    expect(joins.map((r) => r.request_id)).toEqual(["ledger-r2", "ledger-r3"]);
  });

  it("sweeps expired sessions and rolling-prunes throttle hits via the production join path", async () => {
    const now = new Date();
    await sql`insert into web_sessions (token_hash, user_id, username, member, moderator, expires_at)
      values ('ledger-gone','1','a',true,false,${new Date(now.getTime() - 1000)}),
             ('ledger-live','3','c',true,false,${new Date(now.getTime() + 3600_000)})`;
    const bucket = "ledger-join-throttle";
    await sql`insert into web_throttle_hits (bucket, at)
      values (${bucket}, clock_timestamp() - make_interval(mins => 10)),
             (${bucket}, clock_timestamp())`;

    const counts = await pruneModelTables(pgPruneStores(sql), now);
    expect(counts.sessions).toBe(1);
    const sessions = await sql<
      { token_hash: string }[]
    >`select token_hash from web_sessions where token_hash in ('ledger-gone','ledger-live')`;
    expect(sessions.map((r) => r.token_hash)).toEqual(["ledger-live"]);

    // Production prune: judges and records first, then expires old rows. A
    // 5000-minute window or a no-op prune leaves 3 rows and fails here.
    const verdict = await checkJoinThrottle(
      sql as unknown as Parameters<typeof checkJoinThrottle>[0],
      bucket,
      10,
    );
    expect(verdict.limited).toBe(false);
    const hits = await sql<
      { at: Date }[]
    >`select at from web_throttle_hits where bucket = ${bucket} order by at`;
    expect(hits.length).toBe(2);
    const floor = Date.now() - THROTTLE_COUNTER_RETENTION_MINUTES * 60_000 - 60_000;
    for (const h of hits) expect(h.at.getTime()).toBeGreaterThan(floor);
  });

  it("queue ledger settles rows by lifecycle: dequeued removes, failed moves to the dead letter", async () => {
    const ledger = pgQueueLedger(sql);
    const tag = `ledger-${Date.now()}`;
    const done = crypto.randomUUID();
    const dead = crypto.randomUUID();
    const past = new Date(Date.now() - 1000);
    await ledger.enqueued({
      jobId: done,
      kind: "sync-event",
      key: `sync-event:${tag}`,
      availableAt: past,
    });
    await ledger.enqueued({
      jobId: dead,
      kind: "sync-event",
      key: `sync-event:${tag}`,
      availableAt: past,
    });

    await ledger.reserved(done);
    await ledger.released(done, new Date(Date.now() + 300_000));
    await ledger.dequeued(done);
    await ledger.failed(dead, "sync-event", `sync-event:${tag}`, "carrier exhausted");

    const live = await sql<
      { job_id: string }[]
    >`select job_id from queue_jobs where job_id in (${done}::uuid, ${dead}::uuid)`;
    expect(live).toEqual([]);
    const buried = await sql<
      { job_id: string; reason: string }[]
    >`select job_id, reason from queue_failed_jobs where job_id in (${done}::uuid, ${dead}::uuid)`;
    expect(buried.map((r) => r.job_id)).toEqual([dead]);
    expect(buried[0]!.reason).toContain("carrier exhausted");

    // Confirmed recovery discards exactly one dead-letter row.
    const failureId = (
      await sql<{ id: number }[]>`select id from queue_failed_jobs where job_id = ${dead}::uuid`
    )[0]!.id;
    expect(await discardFailedJob(sql, failureId)).toBe(true);
    expect(await discardFailedJob(sql, failureId)).toBe(false);
    const remaining = await sql<
      { job_id: string }[]
    >`select job_id from queue_failed_jobs where job_id = ${dead}::uuid`;
    expect(remaining).toEqual([]);
  });

  it("unique lock holds for its TTL, supersedes only expired leases, releases by token", async () => {
    const lock = pgUniqueLock(sql);
    const key = `ledger-lock-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const first = await lock.acquire(key, SYNC_EVENT.uniqueForSeconds);
    expect(first).not.toBeNull();
    // Still held: a second holder loses.
    expect(await lock.acquire(key, SYNC_EVENT.uniqueForSeconds)).toBeNull();
    // A wrong token cannot release the holder's lease.
    await lock.release(key, crypto.randomUUID());
    expect(await lock.acquire(key, SYNC_EVENT.uniqueForSeconds)).toBeNull();
    await lock.release(key, first!);
    const second = await lock.acquire(key, SYNC_EVENT.uniqueForSeconds);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    await lock.release(key, second!);

    // An expired lease is superseded on the next acquire (TTL self-heal).
    const staleKey = `ledger-lock-stale-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const stale = await lock.acquire(staleKey, -1);
    expect(stale).not.toBeNull();
    const heir = await lock.acquire(staleKey, SYNC_EVENT.uniqueForSeconds);
    expect(heir).not.toBeNull();
    expect(heir).not.toBe(stale);
    await lock.release(staleKey, heir!);
  });
});

describe("retention ledger L8b core member tables", () => {
  const L8B_TABLES = [
    "users",
    "profiles",
    "rsvps",
    "events",
    "featured_contents",
    "discord_event_snapshots",
    "web_oauth_journeys",
  ];

  it("publishes one dedicated row per core member table", () => {
    const doc = read("docs/retention-ledger.md");
    for (const table of L8B_TABLES) {
      const rows = doc
        .split("\n")
        .filter((line) => new RegExp(`^\\| \`${table}\`(?:\\s|\\|)`).test(line));
      expect(rows, `one dedicated ledger row for ${table}`).toHaveLength(1);
    }
    const scope = doc.split("\n").filter((line) => line.startsWith("- "));
    expect(
      scope.some((line) => line.includes("Core member tables")),
      "scope must name the L8b slice",
    ).toBe(true);
    // The cascade promise lives in two new rows (rsvps, events) plus the
    // pre-existing sync-attempts row, so a doc-wide probe cannot see it go
    // stale in one of them: pin it inside each extracted row instead.
    const rowFor = (table: string): string =>
      doc.split("\n").filter((line) => new RegExp(`^\\| \`${table}\`(?:\\s|\\|)`).test(line))[0]!;
    expect(rowFor("rsvps"), "rsvps row must pin its never-firing cascade").toContain(
      "ON DELETE cascade",
    );
    expect(rowFor("events"), "events row must pin its never-firing cascades").toContain(
      "ON DELETE cascade",
    );
    for (const claim of [
      "No age window",
      "eraseMember",
      "bin/erase-member.mjs",
      "upsertRosterUser",
      "ON CONFLICT (id) DO UPDATE",
      "DELETE /events/:key/rsvp",
      "src/events/routes-rsvp.tsx:150",
      "deliberately no `deleteEvent`",
      "no event delete anywhere on this resource",
      "deleteFeatured",
      "Deleting featured content is safe",
      "DISCORD_CACHE_FRESH_MS = 60_000",
      "DISCORD_CACHE_STALE_MS = 600_000",
      "DISCORD_SNAPSHOT_MAX_KEYS = 128",
      "DISCORD_SNAPSHOT_CLEANUP_BATCH = 16",
      "OAUTH_JOURNEY_TTL_SECONDS = 600",
      "OAUTH_JOURNEY_SWEEP_BATCH_SIZE = 1000",
      "tombstone",
      "for update skip locked",
      "member-erasure.md#what-is-deleted",
      "member-erasure.md#what-is-retained-and-why",
      "retain other entries indefinitely",
    ]) {
      expect(doc, `ledger must pin L8b claim: ${claim}`).toContain(claim);
    }
  });

  it("pins the L8b cache/journey constants (read-only)", () => {
    expect(OAUTH_JOURNEY_TTL_SECONDS).toBe(600);
    expect(OAUTH_JOURNEY_SWEEP_BATCH_SIZE).toBe(1000);
    expect(DISCORD_CACHE_FRESH_MS).toBe(60_000);
    expect(DISCORD_CACHE_STALE_MS).toBe(600_000);
    expect(DISCORD_SNAPSHOT_MAX_KEYS).toBe(128);
    expect(DISCORD_SNAPSHOT_CLEANUP_BATCH).toBe(16);
    // None of the seven tables has a retention-days constant or a prune
    // store: the daily model:prune wiring never mentions them. Constants use
    // UPPER_SNAKE (EVENT_RETENTION_DAYS), so the constants probe is a
    // case-insensitive per-table retention regex; singular/plural tolerant,
    // separators flexible. The table stem must sit adjacent to retention (only
    // separators between): a broad `events.*retention` false-positives on the
    // pre-existing EVENT_SEARCH_LOG_RETENTION_DAYS, and a broad
    // `retention.*events` false-positives on trailing `// config/agent-events`
    // comments on the same line. Two tables use a shorter concept prefix in
    // code (DISCORD_SNAPSHOT_*, OAUTH_JOURNEY_*), so those aliases are probed
    // too; the exact-name pin below ends synonym evasion entirely.
    const constants = read("src/jobs/constants.ts");
    const ALIAS_STEMS: Record<string, string[]> = {
      discord_event_snapshots: ["discord_snapshot"],
      web_oauth_journeys: ["oauth_journey"],
    };
    const stemsFor = (table: string): string[] => {
      const toStem = (name: string): string =>
        name
          .split("_")
          .map((part) => part.replace(/s$/, "s?"))
          .join(".?");
      return [toStem(table), ...(ALIAS_STEMS[table] ?? []).map(toStem)];
    };
    for (const table of L8B_TABLES) {
      for (const stem of stemsFor(table)) {
        expect(constants, `no retention-days constant may name ${table}`).not.toMatch(
          new RegExp(`${stem}[_\\-\\s]*retention|retention[_\\-\\s]*${stem}`, "i"),
        );
      }
    }
    // Exact-name pin: no *_RETENTION_DAYS may appear beyond the known six.
    // A synonym (DISCORD_SNAPSHOT_RETENTION_DAYS, OAUTH_JOURNEY_RETENTION_DAYS)
    // keeps the stem probe green when the alias list drifts; this fails it.
    const retentionNames = [...constants.matchAll(/export const ([A-Z0-9_]*RETENTION_DAYS)\b/g)]
      .map((m) => m[1])
      .sort();
    expect(retentionNames).toEqual([
      "AGENT_EVENT_AUDIT_RETENTION_DAYS",
      "BOARD_VIEW_LOG_RETENTION_DAYS",
      "EVENT_SEARCH_LOG_RETENTION_DAYS",
      "IDEMPOTENCY_KEY_RETENTION_DAYS",
      "JOIN_ATTEMPT_RETENTION_DAYS",
      "MEMBER_ACCESS_LOG_RETENTION_DAYS",
    ]);
    // The wishlist and alert email prunes join the roster for sign-in timestamps.
    // Discard those read references before checking for any other use.
    // Probe "events" by SQL/store shape since it also matches ordinary prose.
    for (const file of ["src/jobs/constants.ts", "src/jobs/cron.ts", "src/jobs/postgres.ts"]) {
      const source =
        file === "src/jobs/postgres.ts"
          ? read(file).replace(/join users u on u\.id = [el]\.member_id\b/g, "")
          : read(file);
      for (const table of L8B_TABLES.filter((name) => name !== "events")) {
        expect(source, `${file} must not prune ${table}`).not.toContain(table);
      }
      expect(read(file), `${file} must not prune events`).not.toContain("delete from events");
      expect(read(file), `${file} must not prune events`).not.toContain("stores.events");
    }
  });

  it("pins the erasure lifecycle: users, profiles, rsvps leave only via eraseMember", () => {
    expect([...ERASURE_TABLES]).toEqual([
      "users",
      "profiles",
      "rsvps",
      "web_sessions",
      "web_session_grace",
      "join_attempts",
      "event_echo_members",
    ]);
    const erasure = read("src/member-erasure.ts");
    expect(erasure).toContain("delete from users where id = ${discordId} returning 1");
    expect(erasure).toContain("delete from profiles where user_id = ${discordId} returning 1");
    expect(erasure).toContain(
      "delete from rsvps where user_id = ${discordId} returning event_id, status",
    );
    // The roster write refreshes in place and never deletes.
    const roster = read("src/db/roster.ts");
    expect(roster).toContain("ON CONFLICT (id) DO UPDATE");
    // Repo-wide: only the erasure deletes users/profiles rows. rsvps has two
    // further member-action writers pinned below, so it is excluded here.
    for (const table of ["users", "profiles"]) {
      const offenders = listTsFiles(join(root, "src")).filter(
        (file) => deleteWindows(readFileSync(file, "utf8"), table).length > 0,
      );
      expect(
        offenders.map((file) => file.replace(root, "").replace(/^\/+/, "")),
        `only member-erasure.ts may delete ${table}`,
      ).toEqual(["src/member-erasure.ts"]);
    }
  });

  it("pins the rsvp member-action paths and the never-firing parent cascade", () => {
    // Member withdraw: exactly that member's row for the event, then a
    // waitlist promotion. The waitlist re-queue deletes and recreates the
    // same member's row to reset both FIFO keys.
    expect(read("src/events/routes-rsvp.tsx")).toContain('app.delete("/events/:key/rsvp"');
    const store = read("src/events/rsvp.ts");
    expect(store).toContain(".delete(rsvps)");
    // The event FK cascades, but no app path deletes an event row, so the
    // cascade never fires (events row below). The live schema check is scoped
    // to the rsvps pgTable block: a file-wide probe stays green on the
    // unrelated event_sync_attempts cascade when the rsvps FK flips.
    expect(read("drizzle/1002_rsvps.sql")).toContain("ON DELETE cascade");
    const schema = read("src/db/admin-schema.ts");
    const rsvpsStart = schema.indexOf("export const rsvps = pgTable(");
    expect(rsvpsStart, "rsvps table must exist in admin-schema").toBeGreaterThanOrEqual(0);
    const rsvpsEnd = schema.indexOf("\nexport const ", rsvpsStart + 1);
    const rsvpsBlock = schema.slice(rsvpsStart, rsvpsEnd < 0 ? undefined : rsvpsEnd);
    expect(rsvpsBlock, "rsvps event_id FK must cascade").toContain(
      '.references(() => events.id, { onDelete: "cascade" })',
    );
    const offenders = listTsFiles(join(root, "src"))
      .filter((file) => deleteWindows(readFileSync(file, "utf8"), "rsvps").length > 0)
      .map((file) => file.replace(root, "").replace(/^\/+/, ""))
      .sort();
    expect(offenders, "only erasure and the member-action store delete rsvps").toEqual([
      "src/events/rsvp.ts",
      "src/member-erasure.ts",
    ]);
  });

  it("pins events: deliberately no delete path, retained indefinitely", () => {
    const reads = read("src/admin/store-event-reads.ts");
    expect(reads).toContain("There is deliberately no deleteEvent");
    expect(read("src/admin/kit-event-edit.ts")).toContain("no event delete anywhere");
    const erasureDoc = read("docs/member-erasure.md");
    expect(erasureDoc).toContain("this command never deletes event rows");
    // Repo-wide: no src file deletes an event row.
    const offenders: string[] = [];
    for (const file of listTsFiles(join(root, "src"))) {
      if (deleteWindows(readFileSync(file, "utf8"), "events").length > 0) offenders.push(file);
    }
    expect(offenders, `no src file may delete events: ${offenders.join(", ")}`).toEqual([]);
  });

  it("pins featured_contents: moderator single-row delete only, audited", () => {
    const store = read("src/admin/store-featured.ts");
    expect(store).toContain("Deleting featured content is safe");
    expect(store).toContain("deleted featured content ${locked.title}");
    const offenders = listTsFiles(join(root, "src"))
      .filter((file) => deleteWindows(readFileSync(file, "utf8"), "featured_contents").length > 0)
      .map((file) => file.replace(root, "").replace(/^\/+/, ""));
    expect(offenders, "only store-featured.ts may delete featured_contents").toEqual([
      "src/admin/store-featured.ts",
    ]);
    const windows = deleteWindows(store, "featured_contents").map(normalizeSqlWindow);
    expect(windows).toEqual([".delete(featuredContents)"]);
  });

  it("pins the discord snapshot cache: bounds, opportunistic cleanup, no prune", () => {
    const fields = Object.values(getTableColumns(discordEventSnapshots)).map(
      (column) => column.name,
    );
    expect(fields).toEqual([
      "key",
      "payload",
      "succeeded_at",
      "retry_at",
      "lease_token",
      "lease_expires_at",
    ]);
    const store = read("src/events/discord-snapshot-postgres.ts");
    expect(store).toContain("Expiring cache bytes only: never events/audit/history");
    expect(normalizeSqlWindow(store)).toContain(
      "delete from discord_event_snapshots where key in ( select key from discord_event_snapshots where coalesce(succeeded_at, '-infinity'::timestamptz) <= clock_timestamp() - make_interval(secs => ${DISCORD_CACHE_STALE_MS / 1000})",
    );
    expect(store).toContain(
      "order by key limit ${DISCORD_SNAPSHOT_CLEANUP_BATCH} for update skip locked",
    );
    expect(store).toContain("capacity.count >= DISCORD_SNAPSHOT_MAX_KEYS");
    expect(read("drizzle/1021_discord-event-snapshots.sql")).toContain(
      "Additive display cache only",
    );
    const offenders = listTsFiles(join(root, "src"))
      .filter(
        (file) => deleteWindows(readFileSync(file, "utf8"), "discord_event_snapshots").length > 0,
      )
      .map((file) => file.replace(root, "").replace(/^\/+/, ""));
    expect(offenders, "only the snapshot store deletes snapshots").toEqual([
      "src/events/discord-snapshot-postgres.ts",
    ]);
  });

  it("pins the oauth journey TTL, tombstone consume, and request-path sweep", () => {
    const fields = Object.values(getTableColumns(webOAuthJourneys)).map((column) => column.name);
    expect(fields).toEqual(["state_hash", "flow", "expires_at", "consumed_at"]);
    const store = read("src/oauth-journeys.ts");
    expect(store).toContain("Keep the tombstone until expiry; never delete on consume");
    expect(store).toContain("values (${stateHash}, ${flow}, now() + ${OAUTH_JOURNEY_TTL_SECONDS}");
    expect(normalizeSqlWindow(store)).toContain(
      "delete from web_oauth_journeys where state_hash in ( select state_hash from web_oauth_journeys where expires_at <= now() order by expires_at, state_hash limit ${OAUTH_JOURNEY_SWEEP_BATCH_SIZE} for update skip locked ) returning state_hash",
    );
    // Request-path sweep on auth/join starts, never the daily model:prune.
    expect(read("src/auth/discord-login.ts")).toContain("await store.journeys.sweepExpired();");
    expect(read("src/join/route-start.ts")).toContain("await store.journeys.sweepExpired();");
    const offenders = listTsFiles(join(root, "src"))
      .filter((file) => deleteWindows(readFileSync(file, "utf8"), "web_oauth_journeys").length > 0)
      .map((file) => file.replace(root, "").replace(/^\/+/, ""));
    expect(offenders, "only the journey store deletes journeys").toEqual(["src/oauth-journeys.ts"]);
    // One batch per request: a loop draining the backlog inside one sweep
    // would hold the auth/join start. The bound is proved by over-batch
    // sweeps (1,001 expired rows -> 1,000 then 1 then 0), not by the SQL text.
    const journeyProof = read("test/oauth-journeys.test.ts");
    for (const name of [
      "memory sweep removes at most one batch per call",
      "postgres sweep drains a multi-batch backlog across calls, never within one request",
    ]) {
      expect(journeyProof, `journey batch proof: ${name}`).toContain(`it("${name}"`);
    }
    // The journey table carries no member key, so erasure never touches it.
    // Scoped to the What-is-deleted section: the retained section names
    // web_oauth_journeys (no member columns, erasure has nothing to delete),
    // which agrees with the ledger. A doc-wide absence pin goes red on merge.
    const erasureDoc = read("docs/member-erasure.md");
    const deletedStart = erasureDoc.indexOf("## What is deleted");
    const retainedStart = erasureDoc.indexOf("## What is retained");
    expect(deletedStart).toBeGreaterThanOrEqual(0);
    expect(retainedStart).toBeGreaterThan(deletedStart);
    const deletedSection = erasureDoc.slice(deletedStart, retainedStart);
    expect(deletedSection).not.toContain("web_oauth_journeys");
  });
});

describe("retention ledger provisional profile rows", () => {
  // Staged deletion promises for tables not yet landed. Each pin names the
  // exact promise phrases, so silently weakening a Provisional row (or
  // dropping its Provisional mark early) fails here instead of going green.
  // The schema/moderation changes replace these with mechanism pins when
  // their tables land.
  it.each([
    ["member_steam_link_requests", "10 minutes", "new start replaces it", "Expiry alone"],
    ["member_steam_links", "No age window", "Unlink deletes", "cascades from `users.id`"],
    ["member_steam_games", "replacement sync", "Opt-out deletes", "Unlink and erasure cascade"],
  ])("pins retention for the dormant %s table", (table, ...claims) => {
    const doc = read("docs/retention-ledger.md");
    const prefix = `| \`${table}\` (dormant)`;
    const rows = doc.split("\n").filter((line) => line.startsWith(prefix));
    expect(rows, `one dedicated ${table} row`).toHaveLength(1);
    const row = rows[0]!;
    for (const claim of [
      ...claims,
      "in the same transaction",
      "src/steam/store.ts",
      "drizzle/1042_member-steam.sql",
      "member-erasure.md#what-is-deleted",
    ]) {
      expect(row, `${table} row must pin: ${claim}`).toContain(claim);
    }
    // The row must render inside the GFM table: no blank line may sit between
    // table rows, or the row drops out as a literal pipe paragraph.
    const lines = doc.split("\n");
    const idx = lines.findIndex((line) => line.startsWith(prefix));
    expect(idx).toBeGreaterThan(0);
    expect(lines[idx - 1]!.trim()).not.toBe("");
    expect(lines[idx - 1]!.startsWith("| ")).toBe(true);
  });

  it("pins retention for the dormant member_game_lists table", () => {
    const rows = read("docs/retention-ledger.md").split("\n");
    const row = rows.filter((line) => line.startsWith("| `member_game_lists` (dormant)"));
    expect(row).toHaveLength(1);
    for (const claim of [
      "12 UTC calendar months after the last recorded sign-in",
      "ACCOUNT_GAME_RETENTION_ENABLED=true",
      "member removes it",
      "Owned games are not stored",
      "cascade from `games.igdb_id` and `users.id`",
      "src/games/account-lists.ts",
      "drizzle/1048_account-game-lists.sql",
      "drizzle/1050_account-price-alerts.sql",
      "The wishlist row stores no email address or send history",
      "member-erasure.md#what-is-deleted",
    ])
      expect(row[0]).toContain(claim);
  });

  it.each([
    ["game_reviews", "Hidden reviews expire 3 years", "author deletes", "updated_at"],
    ["game_review_reports", "3 years after submission", "A decision clears reports", "created_at"],
  ])("pins retention and erasure for %s", (table, age, removal, timestamp) => {
    const rows = read("docs/retention-ledger.md")
      .split("\n")
      .filter((line) => line.startsWith(`| \`${table}\` |`));
    expect(rows).toHaveLength(1);
    for (const claim of [
      age,
      removal,
      timestamp,
      "GAME_REVIEWS_ENABLED=true",
      "36 UTC calendar months",
      "in the same transaction",
      "drizzle/1049_game-reviews.sql",
      "member-erasure.md#what-is-deleted",
    ])
      expect(rows[0], `${table} row must pin: ${claim}`).toContain(claim);
  });

  it("stages profile_reports retention and erasure as Provisional until the moderation change merges", () => {
    const doc = read("docs/retention-ledger.md");
    const rows = doc.split("\n").filter((line) => /^\| `profile_reports`(?:\s|\|)/.test(line));
    expect(rows, "one dedicated profile_reports row").toHaveLength(1);
    const row = rows[0]!;
    for (const claim of [
      "`profile_reports` (Provisional",
      "lands with the moderation change",
      "90 days",
      "Age-only delete of rows older than 90 days",
      "erasure deletes reports about the member and reports they filed",
      "Neither path exists yet",
      "stays Provisional until that change merges",
      "Field hides are written to `activity_log`",
      "indefinite, never edited per subject",
      "member-erasure.md#what-is-deleted",
    ]) {
      expect(row, `profile_reports row must pin: ${claim}`).toContain(claim);
    }
    const lines = doc.split("\n");
    const idx = lines.findIndex((line) => /^\| `profile_reports`(?:\s|\|)/.test(line));
    expect(idx).toBeGreaterThan(0);
    expect(lines[idx - 1]!.trim()).not.toBe("");
    expect(lines[idx - 1]!.startsWith("| ")).toBe(true);
  });

  it("stages the erasure runbook's Provisional profile rows with unlink/erasure wording", () => {
    const docs = read("docs/member-erasure.md");
    const start = docs.indexOf("### Provisional: profile rows (not yet enforced)");
    expect(start, "erasure runbook needs its Provisional profile section").toBeGreaterThanOrEqual(
      0,
    );
    const end = docs.indexOf("## Concurrent rotations");
    expect(end, "Provisional section must sit before Concurrent rotations").toBeGreaterThan(start);
    // Whitespace-collapsed: the doc wraps at ~80 columns, so a wrapped
    // phrase must still pin (same flat() convention as the deletion tests).
    const section = docs.slice(start, end).replace(/\s+/g, " ");
    for (const claim of [
      "### Provisional: profile rows (not yet enforced)",
      "Banner image object (R2)",
      "Deleted with erasure.",
      "`profile_reports` (planned)",
      "90-day rows; erasure deletes reports about the member and reports they filed.",
      "Field hides are written to `activity_log`",
      "retained indefinitely, never edited per subject",
    ]) {
      expect(section, `erasure Provisional section must pin: ${claim}`).toContain(claim);
    }
  });

  it("marks the ledger's profile rows Provisional in the header and scope", () => {
    const doc = read("docs/retention-ledger.md");
    expect(doc).toContain(
      "rows marked Provisional, which publish the decided retention for profile tables not yet landed; each turns landed when its change merges",
    );
    expect(doc).toContain(
      "`profile_reports` remains Provisional until the moderation change merges",
    );
  });
});
