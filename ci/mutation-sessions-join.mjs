// Nightly mutation signal for the auth blast radius: `src/sessions.ts`,
// `src/join/service.ts`, `src/join/route-start.ts` / `src/join/route-callback.ts`, RSVP write
// admission
// (member-denied matrix in routes-rsvp, throttle/waitlist/capacity in rsvp.ts),
// admin write admission (`src/admin/guard.ts`, `src/admin/writeback.ts`),
// moderator recompute (`src/roles.ts`: blank-allowlist/lookup-failure
// fail-open, fabricated membership, name-lenient intersection), wall-time
// admission (`src/admin/validation-wall-time.ts`: fold preference, gap
// refusal, unknown-zone refusal), and the agent-events ingress
// (`src/agent-events/ingress.ts` admission plus `src/agent-events/route.ts`
// refusals).
//
// Each mutant weakens exactly one auth check (expired-session blindness, lost
// revocation, throttle/review bypass, forged join outcomes, admin guard bypass,
// refused write-back dispatched, moderator fail-open, wall-time misresolve,
// ingress auth/replay/idempotency bypass, route refusal bypass). The runner applies
// one mutant at a time to the working tree, runs the hermetic DB-free kill
// suite, then restores the file byte-for-byte (hash-verified). A mutant the
// suite fails to kill is a coverage gap, not a test failure.
//
// hermetic: the kill suite uses the memory session store and stubbed fetch, so
// this runs with no DATABASE_URL, no Discord, no secrets. Postgres-store SQL
// mutants are deliberately out of scope here; they need a live database and
// belong in a follow-up, not in this nightly slice.
//
// Exit codes: 0 = report written (survivors are data, listed in the report).
// 1 = runner infrastructure failure (unmutated suite not green, a run with no
// verdict, stale anchor, restore mismatch).
// 2 = usage error or missing vitest. The workflow stays non-blocking: no
// required check reads this job, whatever it reports.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = join(repoRoot, "artifacts", "mutation-sessions-join");
const VITEST = join(repoRoot, "node_modules", ".bin", "vitest");
const MUTANT_TIMEOUT_MS = 300_000;

// DB-free kill suite: memory session store + stubbed fetch only. Every file
// below passes with DATABASE_URL unset.
const KILL_SUITE = [
  "test/safe-next-control-bytes.test.ts",
  "test/memory-session-same-token-contract.test.ts",
  "test/session-prelogin-revoke.test.ts",
  "test/session-recovery.test.ts",
  "test/admin-session-recovery.test.ts",
  "test/join-blocked-copy.test.ts",
  "test/guild-join-failure-classification.test.ts",
  "test/join-blank-bot.test.ts",
  "test/join-idempotence.test.ts",
  "test/w15b-exposure-throttle-race.test.ts",
  "test/rsvp-member-denied.test.ts",
  "test/rsvp-throttle-denied.test.ts",
  "test/rsvp-waitlist-admission.test.ts",
  "test/admin-write-admission.test.ts",
  "test/admin-writeback-refusal.test.ts",
  "test/moderator-malformed-success.test.ts",
  "test/event-time-validation.test.ts",
  "test/agent-events-ingress-auth.test.ts",
  "test/agent-events-ingress-replay.test.ts",
  "test/agent-events-route-refusal.test.ts",
];

const DB_URL_VARS = ["DATABASE_URL", "AUDIT_IMPORT_TEST_DATABASE_URL", "LEGACY_DATABASE_URL"];

// One auth-check weakening each. `find` must occur exactly once in `file`;
// when the source drifts the mutant reports STALE instead of silently
// mutating the wrong line.
export const MUTANTS = [
  {
    id: "S1-live-expiry-blind",
    file: "src/sessions.ts",
    note: "memory store honors revoked/expiry reads: expired sessions stay live",
    find: "      r.expiresAt <= clock() ||",
    replace: "      false ||",
  },
  {
    id: "S2-replace-keeps-old",
    file: "src/sessions.ts",
    note: "fresh login retires the presented session: the prior token survives replace",
    find: 'throw new Error("Session replacement must use a fresh token");\n      }\n      rows.delete(oldHash);',
    replace: 'throw new Error("Session replacement must use a fresh token");\n      }',
  },
  {
    id: "S3-rotate-unknown-succeeds",
    file: "src/sessions.ts",
    note: "rotation of a consumed/unknown token reports success and mints a session",
    find: "const source = live(oldHash);\n      if (!source) return false;",
    replace: "const source = live(oldHash);\n      if (!source) return true;",
  },
  {
    id: "S4-revoke-noop",
    file: "src/sessions.ts",
    note: "revocation deletes the row: revoked tokens stay readable",
    find: "async revoke(hash) {\n      rows.delete(hash);\n      dropGraceForToken(hash);\n    },",
    replace: "async revoke(hash) {\n    },",
  },
  {
    id: "S5-revoke-wrong-user",
    file: "src/sessions.ts",
    note: "fresh login revokes only the same user's sessions: other users are revoked instead",
    find: "if (hash !== exceptTokenHash && r.userId === userId && r.expiresAt > clock())\n          rows.delete(hash);",
    replace:
      "if (hash !== exceptTokenHash && r.userId !== userId && r.expiresAt > clock())\n          rows.delete(hash);",
  },
  {
    id: "S6-create-drops-member",
    file: "src/sessions.ts",
    note: "created sessions keep their member/moderator flags: flags are cleared on write",
    find: "rows.set(s.tokenHash, {\n        ...s,",
    replace:
      "rows.set(s.tokenHash, {\n        ...s,\n        member: false,\n        moderator: false,",
  },
  {
    id: "J3-safeNext-allows-del",
    file: "src/join/service.ts",
    note: "post-join redirect rejects control bytes: DEL survives into the Location header",
    find: 'if (typeof raw !== "string" || raw === "" || /[\\s\\x00-\\x1f\\x7f]/.test(raw)) return null;',
    replace:
      'if (typeof raw !== "string" || raw === "" || /[\\s\\x00-\\x1f]/.test(raw)) return null;',
  },
  {
    id: "J5-finishJoin-outcome-swap",
    file: "src/join/service.ts",
    note: "bot result maps to the join outcome: added and already_member are swapped",
    find: 'const outcome: JoinOutcome = result === "joined" ? "added" : "already_member";',
    replace: 'const outcome: JoinOutcome = result === "joined" ? "already_member" : "added";',
  },
  {
    id: "J6-finishJoin-throw-mislabels",
    file: "src/join/service.ts",
    note: "bot transport failure degrades: the attempt is recorded as error instead of degraded",
    find: 'return { kind: "recoverable", outcome: "degraded", requestId: null };',
    replace: 'return { kind: "recoverable", outcome: "error", requestId: null };',
  },
  {
    id: "J7-recordAttempt-forces-added",
    file: "src/join/service.ts",
    note: "join attempts record their real outcome: every row is recorded as added",
    find: "VALUES (${attempt.outcome}, ${attempt.source}, ${attempt.requestId}, ${attempt.discordId})",
    replace: 'VALUES (${"added"}, ${attempt.source}, ${attempt.requestId}, ${attempt.discordId})',
  },
  {
    id: "J8-failed-maps-added",
    file: "src/join/service.ts",
    note: "bot refusal degrades: a failed add is recorded as a successful added join",
    find: 'return { kind: "recoverable", outcome: "degraded", requestId };',
    replace:
      'return { kind: "recoverable", outcome: result === "failed" ? "added" : "degraded", requestId };',
  },
  {
    id: "J9-state-cookie-binding-dropped",
    file: "src/join/route-callback.ts",
    note: "callback state must match the journey cookie: the binding is dropped",
    find: "state && expected && state === expected ? await storeFor()",
    replace: "state && expected ? await storeFor()",
  },
  {
    id: "J10-journey-replay-admitted",
    file: "src/join/route-callback.ts",
    note: "callback admits a consumed journey: a replayed state is accepted",
    find: '(await store.journeys.consume(await hashToken(state!), "join")',
    replace: '(true || await store.journeys.consume(await hashToken(state!), "join")',
  },
  {
    id: "J11-start-throttle-ignored",
    file: "src/join/route-start.ts",
    note: "start route ignores its per-client budget: no 429 is returned",
    find: "if (verdict.limited) {\n    return publicRateLimitResponse(",
    replace: "if (verdict.limited && false) {\n    return publicRateLimitResponse(",
  },
  {
    id: "J12-callback-throttle-ignored",
    file: "src/join/route-callback.ts",
    note: "callback ignores its per-client budget: token exchanges are unthrottled",
    find: "const verdict = await joinThrottleVerdict(request, env, requestId);\n      if (verdict.limited) {",
    replace:
      "const verdict = await joinThrottleVerdict(request, env, requestId);\n      if (verdict.limited && false) {",
  },
  {
    id: "R1-member-guard-bypassed",
    file: "src/events/routes-rsvp.tsx",
    note: "member() guard: non-member sessions are admitted to RSVP writes (member-denied matrix)",
    find: 'if (!session.member) return jsonRefusal(c, "forbidden", 403);',
    replace: 'if (false) return jsonRefusal(c, "forbidden", 403);',
  },
  {
    id: "R2-throttle-budget-ignored",
    file: "src/events/rsvp.ts",
    note: "per-member 12/min write budget: an over-budget write is still accepted (throttle budget)",
    find: "if (r && r.n >= maxAttempts) return { limited: true, retryAfter: Math.max(1, r.wait) } as const;",
    replace:
      "if (r && r.n >= maxAttempts && false) return { limited: true, retryAfter: Math.max(1, r.wait) } as const;",
  },
  {
    id: "R3-waitlist-bypassed",
    file: "src/events/rsvp.ts",
    note: "new going answers join the waitlist line first: they take a seat directly (waitlist/capacity admission)",
    find: 'status === "going" && existing?.status !== "going" ? "waitlisted" : status;',
    replace: 'status === "going" && existing?.status !== "going" ? status : status;',
  },
  {
    id: "A1-guard-bypass-admits-member",
    file: "src/admin/guard.ts",
    note: "admin moderator gate: any signed-in session is admitted to admin writes (write admission)",
    find: "if (row?.moderator) {",
    replace: "if (row) {",
  },
  {
    id: "A2-refusal-dispatched-as-published",
    file: "src/admin/writeback.ts",
    note: "refused (draft) write-back stays suppressed: it is forced onto the published carrier",
    find: "await enqueueEventSync(env, wb.eventKey, wb.status, requestId);",
    replace: 'await enqueueEventSync(env, wb.eventKey, "published", requestId);',
  },
  {
    id: "R4-blank-allowlist-admits",
    file: "src/roles.ts",
    note: "blank moderator allowlist denies without a lookup: it admits instead",
    find: "if (opts.moderatorRoleIds.length === 0) return false;",
    replace: "if (opts.moderatorRoleIds.length === 0) return true;",
  },
  {
    id: "R5-fetch-failure-admits",
    file: "src/roles.ts",
    note: "failed role lookup fails closed: the failure fabricates full membership",
    find: "        guild_id: opts.guildId,\n      });\n      return null;",
    replace:
      "        guild_id: opts.guildId,\n      });\n      return { roles: opts.moderatorRoleIds, joinedAt: null };",
  },
  {
    id: "R6-lookup-failure-admits",
    file: "src/roles.ts",
    note: "unresolved membership fails closed: it admits as moderator",
    find: "if (!member) return false;",
    replace: "if (!member) return true;",
  },
  {
    id: "R7-any-role-admits",
    file: "src/roles.ts",
    note: "moderator check intersects IDs: any role string admits",
    find: "return memberRoles.some((r) => allow.has(r));",
    replace: "return memberRoles.length > 0;",
  },
  {
    id: "W1-fold-later-resolves-earlier",
    file: "src/admin/validation-wall-time.ts",
    note: "fold-ambiguous times resolve to the later occurrence: they resolve to the earlier one",
    find: 'return new Date(fold === "later" ? Math.max(...instants) : Math.min(...instants));',
    replace: 'return new Date(fold === "later" ? Math.min(...instants) : Math.max(...instants));',
  },
  {
    id: "W2-gap-time-admitted",
    file: "src/admin/validation-wall-time.ts",
    note: "spring-forward gap times are refused: they resolve to an instant",
    find: "if (candidates.size === 0) {",
    replace: "if (false) {",
  },
  {
    id: "W3-unknown-timezone-admitted",
    file: "src/admin/validation-wall-time.ts",
    note: "unknown zones are refused with a ValidationError: they fall through to the Intl throw",
    find: "if (!isKnownTimezone(timezone))",
    replace: "if (false)",
  },
  {
    id: "E1-anon-admitted",
    file: "src/agent-events/ingress.ts",
    note: "machine credential gate: anonymous hits stay 401 (auth bypass)",
    find: "if (!grant)",
    replace: "if (false)",
  },
  {
    id: "E2-wrong-caller-admitted",
    file: "src/agent-events/ingress.ts",
    note: "admitted-caller gate: a foreign agent stays 403 wrong_caller (auth bypass)",
    find: 'if (cfg.callerAgentId === "" || grant.agent_id !== cfg.callerAgentId) {',
    replace: "if (false) {",
  },
  {
    id: "E3-wrong-guild-admitted",
    file: "src/agent-events/ingress.ts",
    note: "staging-guild gate: a foreign guild stays 403 (auth bypass)",
    find: 'if (cfg.stagingGuildId !== "" && grant.guild_id !== cfg.stagingGuildId) {',
    replace: "if (false) {",
  },
  {
    id: "E4-replay-spends-budget",
    file: "src/agent-events/ingress.ts",
    note: "replay free pass: a stored replay answers without spending rate budget (replay spends budget)",
    find: "if (!replay) {",
    replace: "if (true) {",
  },
  {
    id: "E4b-fresh-skips-budget",
    file: "src/agent-events/ingress.ts",
    note: "fresh rate limit: a fresh create with spent mutating budgets stays 429 rate_limited (rate-limit bypass)",
    find: "if (!replay) {",
    replace: "if (false) {",
  },
  {
    id: "E5-envelope-unvalidated",
    file: "src/agent-events/ingress.ts",
    note: "op/idempotency_key envelope: a keyless envelope stays 422 (idempotency bypass)",
    find: 'if (typeof op !== "string" || typeof idem !== "string" || idem === "" || idem.length > 255) {',
    replace: "if (false) {",
  },
  {
    id: "E6-unknown-op-admitted",
    file: "src/agent-events/ingress.ts",
    note: "five-op allowlist: an unknown op stays 403 forbidden_action (auth bypass)",
    find: "if (!(OPS as readonly string[]).includes(op))",
    replace: "if (false)",
  },
  {
    id: "E7-raced-replay-ignored",
    file: "src/agent-events/ingress.ts",
    note: "under-lock raced recheck: a concurrent store answers replayed (idempotency bypass)",
    find: "if (raced) {",
    replace: "if (false) {",
  },
  {
    id: "G1-disabled-proceeds",
    file: "src/agent-events/route.ts",
    note: "disabled ingress stays 404 and never reaches the store seam (refusal bypass)",
    find: "if (!cfg.enabled) {",
    replace: "if (false) {",
  },
  {
    id: "G2-unavailable-proceeds",
    file: "src/agent-events/route.ts",
    note: "unconfigured store stays 503 instead of proceeding (refusal bypass)",
    find: "if (!injected && !url)",
    replace: "if (false)",
  },
  {
    id: "G3-bearer-dropped",
    file: "src/agent-events/route.ts",
    note: "bearer credential reaches admission: a valid bearer stays past 401 (refusal bypass)",
    find: "return m ? m[1]! : null;",
    replace: "return null;",
  },
];

function sha(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

// green: every test passed. red: a test failed. error: no verdict (spawn failure,
// timeout, signal, or an exit code vitest does not use for test failures).
export function verdictFor({ status, signal, error }) {
  if (error || signal || status === null) return "error";
  if (status === 0) return "green";
  if (status === 1) return "red";
  return "error";
}

const OUTCOME = {
  red: { status: "killed", detail: "kill suite failed as expected" },
  green: { status: "survived", detail: "kill suite passed; coverage gap" },
  error: { status: "error", detail: "kill suite gave no verdict" },
};

// Default kill command: the hermetic suite, DB-free by construction.
function defaultKill(suite) {
  const env = { ...process.env };
  for (const name of DB_URL_VARS) delete env[name];
  const child = spawnSync(process.execPath, [VITEST, "run", ...suite], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: MUTANT_TIMEOUT_MS,
  });
  const output = [child.stdout, child.stderr].filter(Boolean).join("\n").slice(-4000);
  return { verdict: verdictFor(child), output };
}

export function runMutant(root, mutant, kill = defaultKill, suite = KILL_SUITE) {
  const path = join(root, mutant.file);
  const before = readFileSync(path, "utf8");
  const beforeHash = sha(before);
  const occurrences = countOccurrences(before, mutant.find);
  if (occurrences !== 1) {
    return {
      id: mutant.id,
      status: occurrences === 0 ? "stale" : "ambiguous",
      detail: `anchor occurs ${occurrences}x`,
    };
  }
  const started = Date.now();
  writeFileSync(path, before.replace(mutant.find, mutant.replace));
  // Targeted restore, never a whole-tree checkout: only this mutant's exact
  // replacement is reversed, then the hash must match the pre-run content.
  // Restore failures are collected, never thrown from `finally` (lint:
  // noUnsafeFinally); the file is left intact for inspection on mismatch.
  const restore = () => {
    const mutated = readFileSync(path, "utf8");
    if (!mutated.includes(mutant.replace)) {
      return `${mutant.id}: mutated text missing at restore; refusing to touch ${mutant.file}`;
    }
    writeFileSync(path, mutated.replace(mutant.replace, mutant.find));
    if (sha(readFileSync(path, "utf8")) !== beforeHash) {
      return `${mutant.id}: restore hash mismatch in ${mutant.file}; left intact for inspection`;
    }
    return null;
  };
  let outcome;
  try {
    const { verdict, output } = kill(suite);
    const { status, detail } = OUTCOME[verdict] ?? OUTCOME.error;
    outcome = { id: mutant.id, status, detail, output, ms: Date.now() - started };
  } finally {
    outcome = outcome ?? { id: mutant.id, status: "error", detail: "kill command threw" };
    outcome.restoreError = restore();
  }
  if (outcome.restoreError) throw new Error(outcome.restoreError);
  return outcome;
}

export function renderReport({ sha: headSha, startedAt, results }) {
  const killed = results.filter((r) => r.status === "killed").length;
  const survived = results.filter((r) => r.status === "survived");
  const stale = results.filter((r) => r.status !== "killed" && r.status !== "survived");
  const lines = [
    "# Mutation report: sessions + join + rsvp + admin + roles + wall-time + agent-events (nightly, non-blocking)",
    "",
    `- head: ${headSha}`,
    `- started: ${startedAt}`,
    `- kill suite: ${KILL_SUITE.length} files, DB-free (memory store, stubbed fetch)`,
    `- score: ${killed}/${results.length} mutants killed`,
    "",
    "| mutant | file | status | what it proves |",
    "| --- | --- | --- | --- |",
    ...results.map((r) => {
      const m = MUTANTS.find((x) => x.id === r.id) ?? { file: "?", note: r.detail ?? "" };
      return `| ${r.id} | ${m.file} | ${r.status.toUpperCase()} | ${m.note} |`;
    }),
    "",
  ];
  if (survived.length) {
    lines.push("## Surviving mutants (coverage gaps)", "");
    for (const r of survived) lines.push(`- ${r.id}: kill suite passed with the check weakened.`);
    lines.push("");
  }
  if (stale.length) {
    lines.push("## Mutants without a verdict (stale or ambiguous anchor, or runner error)", "");
    for (const r of stale) lines.push(`- ${r.id}: ${r.detail}.`);
    lines.push("");
  }
  const report = {
    head: headSha,
    startedAt,
    suite: KILL_SUITE,
    score: { killed, total: results.length },
    results,
  };
  return { json: JSON.stringify(report, null, 2) + "\n", markdown: lines.join("\n") };
}

export function run(root, kill = defaultKill) {
  if (!existsSync(VITEST)) {
    console.error("vitest is not installed; run npm ci --include=dev first.");
    return 2;
  }
  const missing = KILL_SUITE.filter((file) => !existsSync(join(root, file)));
  if (missing.length) {
    console.error(`refusing: kill-suite files are missing: ${missing.join(", ")}`);
    return 1;
  }
  // Guard: the runner rewrites working-tree files briefly. Refuse when a
  // target file is dirty so a mutant never stacks on uncommitted work.
  if (!process.argv.includes("--allow-dirty")) {
    try {
      const targets = [...new Set(MUTANTS.map((m) => m.file))];
      const dirty = execFileSync("git", ["status", "--porcelain", "--", ...targets], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      if (dirty) {
        console.error(
          `refusing: target files are dirty:\n${dirty}\nre-run with --allow-dirty on a clean tree.`,
        );
        return 1;
      }
    } catch {
      console.error("refusing: cannot confirm a clean tree (git status failed).");
      return 1;
    }
  }
  let headSha = "unknown";
  try {
    headSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    // Report still names the run; the sha is informational.
  }
  const baseline = kill(KILL_SUITE);
  if (baseline.verdict !== "green") {
    console.error(`refusing: the kill suite is ${baseline.verdict} on the unmutated tree.`);
    console.error(baseline.output);
    return 1;
  }
  const startedAt = new Date().toISOString();
  const results = MUTANTS.map((m) => runMutant(root, m, kill));
  const { json, markdown } = renderReport({ sha: headSha, startedAt, results });
  rmSync(REPORT_DIR, { recursive: true, force: true });
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, "report.json"), json);
  writeFileSync(join(REPORT_DIR, "report.md"), markdown);
  const stale = results.filter((r) => r.status !== "killed" && r.status !== "survived");
  const survivedRows = survived(results);
  console.log(
    `mutation sessions+join+rsvp+admin+roles+wall-time+agent-events: ${results.length - survivedRows.length - stale.length}/${results.length} killed.`,
  );
  console.log(`report: artifacts/mutation-sessions-join/report.{json,md}`);
  for (const r of [...survivedRows, ...stale])
    console.log(`- ${r.id}: ${r.status} (${r.detail ?? ""})`);
  return stale.length ? 1 : 0;
}

function survived(results) {
  return results.filter((r) => r.status === "survived");
}

function selftest() {
  let cases = 0;
  const check = (name, fn) => {
    fn();
    cases += 1;
    console.log(`ok: ${name}`);
  };

  check("all 38 mutation anchors match the current implementation exactly once", () => {
    assert.equal(MUTANTS.length, 38);
    for (const mutant of MUTANTS) {
      const source = readFileSync(join(repoRoot, mutant.file), "utf8");
      assert.equal(
        countOccurrences(source, mutant.find),
        1,
        `${mutant.id}: stale or ambiguous anchor`,
      );
    }
  });

  // End-to-end mutant cycle against a scratch tree with stub kill commands.
  check("killed mutant restores the file byte-for-byte", () => {
    const dir = join(repoRoot, "artifacts", ".mutation-selftest");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      const target = join(dir, "sample.ts");
      writeFileSync(target, "const guard = true;\n");
      const mutant = {
        id: "T1",
        file: "sample.ts",
        find: "guard = true",
        replace: "guard = false",
      };
      const before = readFileSync(target, "utf8");
      const result = runMutant(dir, mutant, () => ({ verdict: "red", output: "1 failed" }));
      assert.equal(result.status, "killed");
      assert.equal(readFileSync(target, "utf8"), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("survived mutant is reported, not thrown", () => {
    const dir = join(repoRoot, "artifacts", ".mutation-selftest");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "sample.ts"), "const guard = true;\n");
      const mutant = {
        id: "T2",
        file: "sample.ts",
        find: "guard = true",
        replace: "guard = false",
      };
      const result = runMutant(dir, mutant, () => ({ verdict: "green", output: "all passed" }));
      assert.equal(result.status, "survived");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("drifted anchor reports stale without writing", () => {
    const dir = join(repoRoot, "artifacts", ".mutation-selftest");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "sample.ts"), "const other = 1;\n");
      const mutant = {
        id: "T3",
        file: "sample.ts",
        find: "guard = true",
        replace: "guard = false",
      };
      const result = runMutant(dir, mutant, () => {
        throw new Error("kill must not run on a stale mutant");
      });
      assert.equal(result.status, "stale");
      assert.equal(readFileSync(join(dir, "sample.ts"), "utf8"), "const other = 1;\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("kill verdict: exit 0 is green, exit 1 is red, anything else is error", () => {
    assert.equal(verdictFor({ status: 0, signal: null }), "green");
    assert.equal(verdictFor({ status: 1, signal: null }), "red");
    assert.equal(verdictFor({ status: 2, signal: null }), "error");
    assert.equal(verdictFor({ status: null, signal: "SIGTERM" }), "error");
    assert.equal(verdictFor({ status: 1, error: new Error("ETIMEDOUT") }), "error");
  });

  check("runner error is not counted as a kill", () => {
    const dir = join(repoRoot, "artifacts", ".mutation-selftest");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      const target = join(dir, "sample.ts");
      writeFileSync(target, "const guard = true;\n");
      const before = readFileSync(target, "utf8");
      const mutant = {
        id: "T4",
        file: "sample.ts",
        find: "guard = true",
        replace: "guard = false",
      };
      const result = runMutant(dir, mutant, () => ({ verdict: "error", output: "timed out" }));
      assert.equal(result.status, "error");
      assert.equal(readFileSync(target, "utf8"), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("report renders a row per mutant plus gap sections", () => {
    const { json, markdown } = renderReport({
      sha: "abc1234",
      startedAt: "2026-10-09T00:00:00.000Z",
      results: [
        { id: "S1-live-expiry-blind", status: "killed", detail: "kill suite failed as expected" },
        {
          id: "J3-safeNext-allows-del",
          status: "survived",
          detail: "kill suite passed; coverage gap",
        },
        { id: "S9-gone", status: "stale", detail: "anchor occurs 0x" },
      ],
    });
    const parsed = JSON.parse(json);
    assert.equal(parsed.score.killed, 1);
    assert.equal(parsed.score.total, 3);
    assert.match(markdown, /\| S1-live-expiry-blind \| src\/sessions\.ts \| KILLED \|/);
    assert.match(markdown, /## Surviving mutants/);
    assert.match(markdown, /## Mutants without a verdict/);
  });

  console.log(`mutation sessions-join selftest: ${cases} cases passed.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--selftest" && a !== "--allow-dirty");
  if (unknown.length) {
    console.error("Usage: node ci/mutation-sessions-join.mjs [--selftest] [--allow-dirty]");
    process.exitCode = 2;
  } else {
    process.exitCode = args.includes("--selftest") ? selftest() : run(repoRoot);
  }
}
