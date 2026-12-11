import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import {
  KIT_VIEWER_ROW_NAME,
  normalizeKitViewerRow,
} from "../e2e/kit-parity/member-board-viewer-row.mjs";
import {
  benchmarkDatabase,
  countBackendFrames,
  summarize,
} from "./fixtures/kit-event-read-benchmark.mjs";
import {
  stopCompletedWorkers,
  withPublicVoiceBrowserWorkers,
  withWorkerCleanup,
} from "./fixtures/kit-worker-lifecycle.mjs";
import { createDiscordReadRendezvous } from "./kit-discord-read-rendezvous.mjs";
import { normalizeSection } from "./kit-section-contract.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const job = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
const e2eWorkflow = readFileSync(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf8");

test("the hosted check runs the focused event benchmark after parity and uploads the receipt", () => {
  const steps = job.split(/\n      - /);
  const parity = steps.findIndex((step) => step.startsWith("name: Kit Worker runtime fixture "));
  const benchmark = steps.findIndex((step) =>
    step.startsWith("name: Native Kit event read benchmark "),
  );
  assert.ok(parity >= 0 && parity < benchmark);
  assert.match(steps[benchmark], /run: node ci\/kit-worker-e2e\.mjs --event-read-benchmark\n/);
  assert.match(steps[benchmark + 1], /path: artifacts\/kit-event-read-benchmark\.json\n/);
});

test("event benchmark estimates round trips from calibrated delay and flags unequal DB work", () => {
  const row = (injectedRttMs, calibratedRttMs, elapsedMs, sqlStatements = 4) => ({
    phase: "cold",
    injectedRttMs,
    calibratedRttMs,
    elapsedMs,
    sqlStatements,
    dbConnections: 1,
  });
  const low = [row(0, 1, 30), row(0, 1, 20), row(0, 1, 25)];
  const high = [row(16, 21, 200), row(16, 21, 220), row(16, 21, 210)];
  const ok = summarize([...low, ...high], "cold");
  assert.equal(ok.calibratedRttDeltaMs, 20);
  assert.equal(ok.estimatedDbRoundTrips, 9);
  assert.equal(ok.comparable, true);
  high[0].sqlStatements = 5;
  const mixed = summarize([...low, ...high], "cold");
  assert.equal(mixed.comparable, false);
  assert.equal(mixed.estimatedDbRoundTrips, null);
  const flat = summarize([...low, ...low.map((r) => ({ ...r, injectedRttMs: 16 }))], "cold");
  assert.equal(flat.estimatedDbRoundTrips, null);
});

test("event benchmark accepts only the job service and the named local fixture", () => {
  const hosted = {
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "TogetherWeOwn/two-web-next",
    GITHUB_JOB: "check",
  };
  const service = "postgres://postgres:ci@localhost:5432/postgres";
  const local = "postgres://kit_event_benchmark:ci@127.0.0.1:55432/kit_event_benchmark";
  assert.equal(benchmarkDatabase(service, hosted).hostname, "postgres");
  assert.equal(benchmarkDatabase(local, {}).search, "?sslmode=disable");
  for (const [url, env] of [
    [service, {}],
    [service, { ...hosted, GITHUB_JOB: "another-job" }],
    [local, hosted],
    [`${local}?host=example.com`, {}],
    [local.replace(":ci@", ":other@"), {}],
    [local.replace("127.0.0.1", "example.com"), {}],
    [local.replace(/\/kit_event_benchmark$/, "/postgres"), {}],
  ]) {
    assert.throws(() => benchmarkDatabase(url, env), /requires the CI Postgres service/);
  }
});

test("event benchmark counts only complete PostgreSQL command and error frames", () => {
  function frame(type, body) {
    const header = Buffer.alloc(5);
    header.write(type);
    header.writeUInt32BE(4 + Buffer.byteLength(body), 1);
    return Buffer.concat([header, Buffer.from(body)]);
  }
  const complete = Buffer.concat([
    frame("D", "C in a row is data"),
    frame("C", "SELECT 1\0"),
    frame("C", "COMMIT\0"),
    frame("Z", "I"),
    frame("E", "synthetic failure\0"),
  ]);
  for (let split = 1; split < complete.length; split += 1) {
    const totals = { statements: 0, errors: 0 };
    const count = countBackendFrames(totals);
    count(complete.subarray(0, split));
    assert.equal(totals.errors, 0, "a partial error frame does not count");
    count(complete.subarray(split));
    assert.deepEqual(totals, { statements: 2, errors: 1 });
  }
  const count = countBackendFrames({ statements: 0, errors: 0 });
  assert.throws(() => count(Buffer.from([67, 0, 0, 0, 3])), /invalid fixture PostgreSQL frame/);
});

test("fixture boundaries await closure of completed Workers and retain shared Workers", async () => {
  const signals = [];
  function fixture(name, stopped = false) {
    const { promise, resolve } = Promise.withResolvers();
    const worker = {
      name,
      stopped,
      closed: promise,
      child: {
        kill(signal) {
          signals.push([name, signal]);
          setImmediate(() => {
            worker.stopped = true;
            resolve();
          });
        },
      },
    };
    if (stopped) resolve();
    return worker;
  }
  const shared = fixture("shared");
  const completed = fixture("completed");
  const closed = fixture("closed", true);
  const workers = [shared, completed, closed];
  await stopCompletedWorkers(workers, [shared]);
  assert.deepEqual(signals, [["completed", "SIGTERM"]]);
  assert.equal(completed.stopped, true);
  assert.equal(shared.stopped, false);
  assert.deepEqual(workers, [shared, completed, closed], "retain Worker records for final cleanup");
});

test("parity runner awaits phase cleanup before later fixtures", () => {
  const runner = readFileSync(new URL("./kit-worker-e2e.mjs", import.meta.url), "utf8");
  const parity = parse(runner, { sourceType: "module" }).program.body.find(
    (node) => node.type === "FunctionDeclaration" && node.id?.name === "runWorkerParity",
  );
  assert.ok(parity, "expected the parity runner function");
  const statements = parity.body.body.map(({ start, end }) => runner.slice(start, end));
  const boundaries = [
    ["await runInstalledLive();", "kit, hono", "const archive = await fetch("],
    [
      "PASS installed Worker preserves Kit-owned data redirects",
      "kit, hono, kitWithSession, honoWithSession",
      "const pagePaths = [",
    ],
    [
      "PASS generated Worker reserved method/path parity with API families off",
      "kitWithSession, honoWithSession",
      'startKit("kit-event-writes-on"',
    ],
    [
      "await assertEventReadsParity({",
      "kitWithSession, honoWithSession, feedOn",
      "await assertStaticFeedParity({",
    ],
    ["return { appUrl, direct, enabled };", "kitWithSession", 'startWorker("kit-auth"'],
  ];
  for (const [after, keep, before] of boundaries) {
    const start = statements.findIndex((statement) => statement.includes(after));
    const cleanup = statements.indexOf(`await stopCompletedWorkers(workers, [${keep}]);`);
    const next = statements.findIndex((statement) => statement.includes(before));
    assert.ok(
      start >= 0 && start < cleanup && cleanup < next,
      `confirm Worker closure before ${before}`,
    );
  }
});

test("public voice browser Worker lifecycle", async (t) => {
  const ready = ["start off", "ready off", "start enabled", "ready enabled"];
  const verified = [...ready, "verify"];
  const bothClosed = ["stop off", "stop enabled", "close off", "close enabled"];

  const cases = [
    { name: "closes both before later parity", expected: [...verified, ...bothClosed, "later"] },
    {
      name: "closes the first Worker if the second launch fails",
      failAt: "start enabled",
      expected: [...ready.slice(0, 3), "stop off", "close off"],
    },
    {
      name: "closes both if the second Worker fails readiness",
      failAt: "ready enabled",
      expected: [...ready, ...bothClosed],
    },
    {
      name: "closes both and preserves a browser assertion failure",
      failAt: "verify",
      expected: [...verified, ...bothClosed],
    },
    {
      name: "fails if a bounded stop returns without a close event",
      unconfirmed: true,
      expected: [...verified, ...bothClosed.slice(0, 3)],
    },
    {
      name: "reports unconfirmed closure without replacing a browser assertion",
      failAt: "verify",
      unconfirmed: true,
      expected: [...verified, ...bothClosed.slice(0, 3)],
    },
  ];

  for (const { name, failAt, unconfirmed, expected } of cases) {
    await t.test(name, async (context) => {
      const events = [];
      const failure = new assert.AssertionError({ message: `synthetic failure at ${failAt}` });
      const report = context.mock.method(console, "error", () => {});
      function step(event) {
        events.push(event);
        if (event === failAt) throw failure;
      }
      async function start(name) {
        step(`start ${name}`);
        return { name, origin: `https://${name}.invalid`, stopped: false };
      }
      const proof = withPublicVoiceBrowserWorkers({
        startOff: () => start("off"),
        startEnabled: () => start("enabled"),
        waitForWorker: async ({ name }) => step(`ready ${name}`),
        verify: async (off, enabled) => {
          assert.equal(off, "https://off.invalid");
          assert.equal(enabled, "https://enabled.invalid");
          await nextTurn();
          step("verify");
        },
        stopWorker: async (worker) => {
          step(`stop ${worker.name}`);
          await nextTurn();
          if (worker.name === "enabled") {
            await nextTurn();
            if (unconfirmed) return;
          }
          worker.stopped = true;
          step(`close ${worker.name}`);
        },
      });
      if (failAt) {
        await assert.rejects(proof, (error) => error === failure);
      } else if (unconfirmed) {
        await assert.rejects(proof, /Could not confirm closure .*\(enabled\)/);
      } else {
        await proof;
        step("later");
      }
      assert.deepEqual(events, expected);
      assert.deepEqual(
        report.mock.calls.map(({ arguments: [label, error] }) => [label, error.message]),
        failAt && unconfirmed
          ? [
              [
                "Worker cleanup failed",
                "Could not confirm closure of public voice browser Workers (enabled)",
              ],
            ]
          : [],
      );
    });
  }
});

test("public voice browser Worker lifecycle is awaited before the installed live Worker starts", () => {
  const runner = readFileSync(new URL("./kit-worker-e2e.mjs", import.meta.url), "utf8");
  const start = runner.indexOf("await withPublicVoiceBrowserWorkers({");
  const confirmed = runner.indexOf('console.log("PASS public voice browser Workers stopped")');
  const live = runner.indexOf('await startWorker("kit-live",');
  assert.ok(start >= 0 && start < confirmed && confirmed < live);
  const scope = runner.slice(start, confirmed);
  assert.match(scope, /startWorker\(\s*"kit-voice-off"/);
  assert.match(scope, /startWorker\("kit-voice"/);
  assert.match(
    scope,
    /await verifyKitPublicVoice\(offOrigin, enabledOrigin, databaseUrl, secret\)/,
  );
  assert.match(scope, /waitForWorker: \(instance\) => listen\(instance\.child, instance\.origin/);
  assert.match(scope, /\bstopWorker,\s*\}\);\s*$/);
});

test("public voice browser Worker lifecycle preserves the original error through final cleanup", async (t) => {
  const proofError = new assert.AssertionError({ message: "synthetic browser assertion" });
  const cleanupError = new Error("synthetic final cleanup found a live Worker");
  const report = t.mock.method(console, "error", () => {});
  const cleanupStates = [];
  async function finalCleanup(failed) {
    cleanupStates.push(failed);
    throw cleanupError;
  }
  await assert.rejects(
    withWorkerCleanup(() => Promise.reject(proofError), finalCleanup),
    (error) => error === proofError,
  );
  await assert.rejects(
    withWorkerCleanup(() => Promise.resolve(), finalCleanup),
    (error) => error === cleanupError,
  );
  assert.deepEqual(cleanupStates, [true, false]);
  assert.deepEqual(
    report.mock.calls.map(({ arguments: args }) => args),
    [["Worker cleanup failed", cleanupError]],
  );
  const runner = readFileSync(new URL("./kit-worker-e2e.mjs", import.meta.url), "utf8");
  assert.match(
    runner,
    /const runProof = eventBenchmarkOnly\s*\?\s*runEventReadBenchmark\s*:\s*liveSocketOnly\s*\?\s*runInstalledLive\s*:\s*installedAdminRsvp\s*\?\s*runAdminRsvpControls\s*:\s*runWorkerParity;/,
  );
  assert.match(runner, /await withWorkerCleanup\(runProof, async \(failed\) => \{/);
});

test("the Playwright loader links the parity config before the runner guard refuses local execution", () => {
  const env = { ...process.env };
  delete env.GITHUB_ACTIONS;
  delete env.RUNNER_OS;
  // --list never starts a server or browser. The real isolation guard must
  // reject this off-runner invocation, but module linking must succeed first.
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/playwright/cli.js",
      "test",
      "--config",
      "playwright.kit-parity.config.ts",
      "--list",
    ],
    { cwd: repo, env, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Browser smoke runs only in GitHub Actions on Linux/);
  assert.doesNotMatch(output, /ERR_IMPORT_ATTRIBUTE_MISSING/);
});

test("the isolated Kit fixture config supplies every secret required by the /up journey", () => {
  const readiness = readFileSync(new URL("../src/up-config.ts", import.meta.url), "utf8");
  const required = readiness.match(/REQUIRED_SECRETS = \[([\s\S]*?)\]/)?.[1];
  assert(required, "readiness secret inventory must exist");
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  const vars = worker.match(/vars: \{([\s\S]*?)\n    \}/)?.[1];
  assert(vars, "fixture vars must exist");
  for (const [, name] of required.matchAll(/"([A-Z_]+)"/g)) {
    assert.match(
      vars,
      new RegExp(`${name}: \\"[^\\"]+\\"`),
      `${name} must have a synthetic fixture value`,
    );
  }
  assert.match(worker, /CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false"/);
  assert.match(worker, /CLOUDFLARE_INCLUDE_PROCESS_ENV: "false"/);
});

test("the Kit fixture owns the member board only on its loopback worker", () => {
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  assert.match(worker, /KIT_PARITY_FIXTURE_MEMBER_BOARD: "true"/);
  const hooks = readFileSync(new URL("../web/src/hooks.server.ts", import.meta.url), "utf8");
  assert.match(hooks, /fixtureMemberBoard: env\.KIT_PARITY_FIXTURE_MEMBER_BOARD === "true"/);
  assert.match(hooks, /afterMemberRead:/);
  const ownership = readFileSync(new URL("../src/route-ownership.ts", import.meta.url), "utf8");
  // The override is loopback-gated in the tested core, and no deployed Kit
  // config (web/wrangler.jsonc, the preview Worker) sets the flag.
  assert.match(ownership, /fixtureManifestFor/);
  const deployed = readFileSync(new URL("../web/wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_MEMBER_BOARD/);
  const spec = readFileSync(new URL("../e2e/kit-parity/parity.spec.ts", import.meta.url), "utf8");
  assert.match(spec, /kitFixtureOwnsMemberBoard/);
});

test("the Kit fixture owns the live event detail only on its loopback worker", () => {
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  assert.match(worker, /KIT_PARITY_FIXTURE_EVENT_DETAIL: "true"/);
  const hooks = readFileSync(new URL("../web/src/hooks.server.ts", import.meta.url), "utf8");
  assert.match(hooks, /fixtureEventDetail: env\.KIT_PARITY_FIXTURE_EVENT_DETAIL === "true"/);
  const ownership = readFileSync(new URL("../src/route-ownership.ts", import.meta.url), "utf8");
  assert.match(ownership, /KIT_PARITY_FIXTURE_EVENT_DETAIL/);
  const deployed = readFileSync(new URL("../web/wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_EVENT_DETAIL/);
  const spec = readFileSync(new URL("../e2e/kit-parity/parity.spec.ts", import.meta.url), "utf8");
  assert.match(spec, /kitFixtureOwnsEventDetail/);
  const helper = readFileSync(new URL("../e2e/kit-parity.ts", import.meta.url), "utf8");
  assert.match(helper, /kitFixtureOwnsEventDetail/);
});

test("the Kit browser worker uses shipped join and recovery ownership", () => {
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  const hooks = readFileSync(new URL("../web/src/hooks.server.ts", import.meta.url), "utf8");
  const deployed = readFileSync(new URL("../web/wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(worker, /KIT_PARITY_FIXTURE_JOIN/);
  assert.match(hooks, /fixtureJoin: env\.KIT_PARITY_FIXTURE_JOIN === "true"/);
  assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_JOIN/);
});

test("Kit admin fixture flags are absent from deployed configuration", () => {
  for (const file of ["wrangler.jsonc", "web/wrangler.jsonc", "web/wrangler.staging.jsonc"]) {
    const deployed = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_ADMIN_DASHBOARD/, file);
    assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE/, file);
    assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_ADMIN_EVENT_/, file);
    assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_ADMIN_FEATURED_DELETE/, file);
  }
  const production = readFileSync(
    new URL("../web/wrangler.production.jsonc", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(production, /KIT_PARITY_FIXTURE_ADMIN_EVENT_/);
  assert.doesNotMatch(production, /KIT_PARITY_FIXTURE_ADMIN_FEATURED_DELETE/);
});

test("both loopback parity workers inject the same healthy-empty Discord seam", () => {
  // The cross-target events-calendar comparison renders the partial-source
  // notice only when a target reports a Discord failure, so both loopback
  // workers must simulate the same healthy-empty state or the sections
  // diverge. Both fixtures opt into failure via an explicit test header;
  // the browser journey checks that concurrent Kit reads do not share it.
  // The Kit wrapper MUST assign onto the incoming env object: Kit reads the
  // ambient `cloudflare:workers` env (the entrypoint's original object), so a
  // spread copy passed to worker.fetch is invisible to it and Kit falls back
  // to a live read the fixture fetch stub refuses.
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  assert.match(worker, /"  upcoming: async \(\) => \{",[\s\S]*?"    return \[\];",/);
  assert.match(worker, /lastReadFailed: \(\) => discordRead\.getStore\(\)\?\.failed \?\? false/);
  assert.match(worker, /request\.headers\.get\("x-e2e-discord-read"\) === "failed"/);
  assert.match(worker, /env\.DISCORD_EVENTS = discordEvents;/);
  assert.match(worker, /discordRead\.run\(read, \(\) => worker\.fetch\(request, env, ctx\)\)/);
  assert.doesNotMatch(worker, /\{\s*\.\.\.env,\s*DISCORD_EVENTS/);
  const hono = readFileSync(new URL("../e2e/worker.ts", import.meta.url), "utf8");
  assert.match(
    hono,
    /DISCORD_EVENTS: \{\s*upcoming: async \(\) => \[\],\s*lastReadFailed: \(\) => request\.headers\.get\("x-e2e-discord-read"\) === "failed",\s*\}/,
  );
});

test("installed featured delete exercises normal Admin ownership and fallback", () => {
  const runner = readFileSync(new URL("./kit-worker-e2e.mjs", import.meta.url), "utf8");
  assert.match(
    runner,
    /await assertFeaturedDeleteParity\(\{ kit: admin, off: kitWithSession, databaseUrl \}\)/,
  );
  for (const file of ["src/route-ownership.ts", "src/env.ts", "ci/kit-worker-e2e.mjs"]) {
    const deployed = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(deployed, /KIT_PARITY_FIXTURE_ADMIN_FEATURED_DELETE/, file);
  }
});

for (const [arrival, timely] of [
  [9_999, true],
  [10_000, false],
  [10_001, false],
]) {
  test(`the Kit Discord overlap deadline uses the second arrival at ${arrival}ms`, async () => {
    let clock = 0;
    let resume;
    const wait = createDiscordReadRendezvous({
      now: () => clock,
      pause: () =>
        new Promise((resolve) => {
          resume = resolve;
        }),
    });
    const first = wait("pair", true);
    assert.equal(typeof resume, "function", "the first read must still be waiting");

    clock = arrival;
    const second = wait("pair", false);
    // The partner arrives before the first poll resumes, but not always in time.
    clock = 10_010;
    resume();

    if (timely) {
      await Promise.all([first, second]);
    } else {
      await Promise.all([
        assert.rejects(first, /Timed out waiting for the other Kit Discord read/),
        assert.rejects(second, /Timed out waiting for the other Kit Discord read/),
      ]);
    }
  });
}

test("both loopback parity workers share the raised read budget", () => {
  // The Kit fixture enforces the same `events-read:anon` bucket as the Hono
  // loopback worker (same disposable Postgres, no forwarded client headers),
  // so its generated vars carry the same override (docs/event-read-admission.md).
  const worker = readFileSync(new URL("./kit-worker-dev.mjs", import.meta.url), "utf8");
  assert.match(worker, /E2E_PUBLIC_READ_BUDGET: "600"/);
  const hono = readFileSync(new URL("../e2e/wrangler.jsonc", import.meta.url), "utf8");
  assert.match(hono, /"E2E_PUBLIC_READ_BUDGET": "600"/);
});

test("Kit snapshot updates are pinned and generated Kit baselines fail the CI guard", () => {
  const config = readFileSync(
    new URL("../playwright.kit-parity.config.ts", import.meta.url),
    "utf8",
  );
  assert.match(config, /^  updateSnapshots: "missing",$/m);
  // A missing template would send new images outside the workflow's checked directory.
  assert.ok(
    config.includes('snapshotPathTemplate: "{testDir}/../visual/__screenshots-kit__/{arg}{ext}"'),
  );
  const e2e = readFileSync(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf8");
  const step = e2e
    .split(/\n      - /)
    .find((entry) => entry.startsWith("name: Uncommitted visual baselines\n"));
  assert(step, "browser-smoke must reject uncommitted visual baselines");
  assert.match(
    step,
    /git status --porcelain -- e2e\/visual\/__screenshots__ e2e\/visual\/__screenshots-kit__/,
  );
});

test("Kit member-board parity normalizes only the exact marked viewer row", () => {
  const bare = normalizeSection(`
    <tr aria-current="true"> <td>1</td> <th scope="row">QA Member</th> <td>1</td> </tr>
  `);
  const labeled = bare.replace("QA Member", "QA Member (you)");
  const table = (rows) => `<table><tbody>${rows}</tbody></table>`;
  const unchanged = [
    bare,
    labeled.replace(" aria-current", ""),
    labeled.replace("<tr aria-current>", '<tr aria-current="false">'),
    labeled.replace("<td>1</td><th", "<td>2</td><th"),
    labeled.replace("</th><td>1</td>", "</th><td>2</td>"),
    labeled.replace('scope="row"', 'scope="col"'),
    labeled.replace("QA Member", "Another Member"),
    labeled.replace("(you)", "(You)"),
  ];
  assert.equal(normalizeKitViewerRow(table(labeled)), table(bare));
  for (const row of unchanged) {
    assert.equal(normalizeKitViewerRow(table(row)), table(row));
  }
  assert.equal(normalizeKitViewerRow(table(labeled.repeat(2))), table(bare + labeled));
  assert.match("QA Member", KIT_VIEWER_ROW_NAME);
  assert.match("QA Member (you)", KIT_VIEWER_ROW_NAME);
  assert.doesNotMatch("Another QA Member (you)", KIT_VIEWER_ROW_NAME);
  assert.doesNotMatch("QA Member (You)", KIT_VIEWER_ROW_NAME);
});

test("visual tests re-seed and verify the board state after worker restarts", () => {
  const spec = readFileSync(new URL("../e2e/kit-parity/parity.spec.ts", import.meta.url), "utf8");
  const rsvpHelper = spec.match(
    /function memberGoingRsvp\(\): Promise<void> \{([\s\S]*?)\n\}/,
  )?.[1];
  assert(rsvpHelper, "member RSVP helper must exist");
  assert.match(rsvpHelper, /memberRsvpPromise \?\?= withSessionDb\(/);
  assert.match(
    rsvpHelper,
    /select id, \$\{QA_IDENTITIES\["qa-member"\]!\.discordId\}, 'going'\s+from events where event_key = \$\{SEEDED_EVENT_KEY\}/,
  );
  assert.match(rsvpHelper, /on conflict \(event_id, user_id\) do nothing\s+returning id, status/);
  assert.match(rsvpHelper, /expect\(inserted\?\.status, [^\n]+\)\.toBe\("going"\)/);
  assert.match(rsvpHelper, /\.catch\(\(error: unknown\) => \{\s*memberRsvpPromise = null;/);

  const visuals = spec.match(
    /test\.describe\("kit: member-board visuals", \(\) => \{([\s\S]*?)\n\}\);/,
  )?.[1];
  assert(visuals, "Kit member-board visual tests must exist");
  const honoPoll = visuals.indexOf("api(hono).get(");
  const seedRsvp = visuals.indexOf("await memberGoingRsvp();");
  const kitPoll = visuals.indexOf("api(kit).get(");
  const loadComplete = visuals.indexOf('await page.waitForLoadState("networkidle");');
  const rankedRow = visuals.indexOf("const rankedRow");
  const emptyBoard = visuals.indexOf('.getByRole("main")');
  assert.match(
    visuals,
    /getByRole\("main"\)\s*\.getByRole\("status"\)\s*\.and\(page\.locator\("p"\)\)\s*\.filter\(\{\s*hasText: memberBoardEmptyText\("overall", allowsEndedMemberBoardCopy\(path\)\),\s*\}\),\s*\)\.toBeVisible\(\)/,
  );
  const screenshot = visuals.indexOf("toHaveScreenshot(");
  assert(honoPoll >= 0 && honoPoll < seedRsvp && seedRsvp < kitPoll);
  assert(loadComplete >= 0 && loadComplete < rankedRow && rankedRow < screenshot);
  assert(emptyBoard >= 0 && emptyBoard < screenshot);
  assert.match(
    visuals.slice(rankedRow, emptyBoard),
    /getByRole\("rowheader", \{ name: KIT_VIEWER_ROW_NAME \}\)/,
  );
  assert.match(
    visuals.slice(emptyBoard, screenshot),
    /getByRole\("rowheader", \{ name: "QA Member", exact: false \}\),?\s*\)\.toHaveCount\(\s*0,?\s*\)/,
  );
  assert.match(visuals, /rankedRow\)\.toHaveAttribute\("aria-current", "true"\)/);
  assert.match(visuals, /rankedRow\.getByRole\("cell"\)\)\.toHaveText\(\["1", "1"\]\)/);
  assert.match(visuals, /test\.setTimeout\(120_000\)/);
});

test("Kit visual baselines run on the clean seed before mutating browser journeys", () => {
  const step = (name) => e2eWorkflow.indexOf(`- name: ${name}`);
  const kitVisual = step("Kit visual regression");
  const honoVisual = step("Visual regression");
  const browserJourneys = step("Critical browser journeys");
  const parityJourneys = step("Kit journey parity (Hono vs built Kit Worker)");
  assert(kitVisual >= 0, "the dedicated Kit events-index visual step must exist");
  assert(kitVisual < honoVisual, "Kit visual must run before Hono visual fixture setup");
  assert(honoVisual < browserJourneys, "Hono visual must run before mutating journeys");
  assert(browserJourneys < parityJourneys, "parity journeys remain after browser mutations");
  assert.match(
    e2eWorkflow,
    /name: Kit visual regression\n\s+run: npx playwright test --config playwright\.kit-visual\.config\.ts/,
  );
  assert.match(
    e2eWorkflow,
    /name: Kit journey parity \(Hono vs built Kit Worker\)[\s\S]*?run: >-\n\s+npx playwright test --config playwright\.kit-parity\.config\.ts\s+e2e\/kit-parity\/parity\.spec\.ts/,
  );
});

test("the ranked RSVP uses only the disposable database and cleans up its own row", () => {
  const spec = readFileSync(new URL("../e2e/kit-parity/parity.spec.ts", import.meta.url), "utf8");
  const db = spec.match(/async function withSessionDb<.*>[^\n]*\{([\s\S]*?)\n\}/)?.[1];
  assert(db, "withSessionDb must exist");
  assert.match(
    db,
    /requireGithubRunner\(\);\s*const url = requireTestDatabase\(process\.env\.DATABASE_URL\)/,
  );
  assert.match(db, /postgres\(url, \{ max: 1 \}\)/);
  const seed = spec.match(/function memberGoingRsvp\(\): Promise<void> \{([\s\S]*?)\n\}/)?.[1];
  assert(seed, "memberGoingRsvp must exist");
  assert.match(
    seed,
    /returning id, status`;\s*const \[inserted\] = rows;\s*memberRsvpId = inserted\?\.id \?\? null;/,
  );
  assert.doesNotMatch(seed, /api\(/);
  const teardown = spec.match(/test\.afterAll\(async \(\) => \{([\s\S]*?)\n\}\);/)?.[1];
  assert(teardown, "worker teardown must exist");
  assert.match(
    teardown,
    /const id = memberRsvpId;\s*if \(id !== null\) \{\s*await withSessionDb\(/,
  );
  assert.match(teardown, /delete from rsvps where id = \$\{id\} returning id`/);
  assert.match(teardown, /expect\(deleted, [^\n]+\)\.toHaveLength\(1\)/);
  assert.match(teardown, /expect\(qaLoginCount, "exactly one shared QA login"\)\.toBe\(1\)/);
  assert.doesNotMatch(teardown, /api\(/);
});

test("the ranked RSVP is established before the first cache-settling /events GET", () => {
  // The cross-target events-calendar comparison races the documented
  // isolate-local anon-cache convergence window (src/events/anon-cache.ts:
  // other isolates converge only on expiry, 60 s on /events) unless every
  // settled guest entry already carries the ranked count. Seed it before
  // either isolate settles an entry; the DB fixture does not retire caches.
  const spec = readFileSync(new URL("../e2e/kit-parity/parity.spec.ts", import.meta.url), "utf8");
  const setup = spec.match(
    /test\.beforeAll\(async \(\{ playwright \}\) => \{([\s\S]*?)\n\}\);/,
  )?.[1];
  assert(setup, "worker setup must exist");
  assert.match(
    setup,
    /await memberCookie\(hono\);[\s\S]*?await memberGoingRsvp\(\);[\s\S]*?await contexts\.get\(hono\.name\)!\.dispose\(\);/,
  );
  const lines = spec.split("\n");
  const rsvpLine = lines.findIndex((line) => /^\s*await memberGoingRsvp\(\);/.test(line)) + 1;
  const getLine = lines.findIndex((line) => /\.get\("\/events"\)/.test(line)) + 1;
  assert(rsvpLine > 0, "memberGoingRsvp must be called at least once");
  assert(getLine > 0, "an anonymous GET /events must exist");
  assert(
    rsvpLine < getLine,
    `ranked RSVP established at line ${rsvpLine}, after the first cache-settling GET /events at line ${getLine}`,
  );
});

test("the required check runs the parity selftests in their own fail-closed step", () => {
  const step = job
    .split(/\n      - /)
    .find((entry) => entry.startsWith("name: Kit parity gate selftests\n"));
  assert(
    step,
    "check must run the parity gate selftests independently of its pinned coverage command",
  );
  assert.match(
    step,
    /^        if: \(needs\.scope\.outputs\.docs_only != 'true' && needs\.scope\.outputs\.draft != 'true'\)$/m,
  );
  assert.doesNotMatch(step, /continue-on-error:/);
  assert.equal(
    step.match(/^        run: (.+)$/m)?.[1],
    "node --test ci/kit-parity-gates.test.mjs ci/kit-parity-origin.test.mjs ci/check-kit-parity.test.mjs ci/check-kit-perf.test.mjs ci/budget-fragments.test.mjs ci/bundle-inventory-acceptance.test.mjs ci/kit-visual-accept.test.mjs ci/kit-parity-ci-wiring.test.mjs ci/kit-section-normalization.test.mjs",
  );
});
