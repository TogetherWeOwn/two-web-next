import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  WATCH_DEFAULTS,
  configFromEnv,
  probeReadiness,
  watchProduction,
} from "./post-deploy-watch.mjs";

const PROMOTED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const healthy = (versionId = PROMOTED) => ({
  db: "ok",
  pending_migrations: 0,
  status: "healthy",
  revision: { version_id: versionId, commit: "a".repeat(40) },
});

function upFetch(answer) {
  return async (url) => {
    assert.equal(new URL(url).pathname, "/up");
    const response = await answer();
    if (response instanceof Response) return response;
    const { status = 200, body } = response;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
}

async function probe(answer) {
  return probeReadiness({
    origin: "https://togetherweown.com",
    versionId: PROMOTED,
    fetchImpl: upFetch(answer),
  });
}

test("readiness: healthy or degraded on the promoted version is ok", async () => {
  assert.deepEqual(await probe(() => ({ body: healthy() })), { state: "ok" });
  assert.deepEqual(await probe(() => ({ body: { ...healthy(), status: "degraded" } })), {
    state: "ok",
  });
});

test("readiness: another live version stands the watch down, even when unhealthy", async () => {
  for (const status of [200, 503]) {
    const result = await probe(() => ({ status, body: healthy(OTHER) }));
    assert.equal(result.state, "superseded");
    assert.match(result.reason, new RegExp(OTHER));
  }
});

test("readiness: only complete bodies within 16 KiB can provide version evidence", async () => {
  for (const [version, status, expected] of [
    [PROMOTED, 200, { state: "ok" }],
    [OTHER, 503, { state: "superseded", reason: `production now serves ${OTHER}` }],
  ]) {
    const body = JSON.stringify({ ...healthy(version), extra: "é" });
    const bytes = new TextEncoder().encode(body.padEnd(16 * 1024 - 1));
    assert.equal(bytes.byteLength, 16 * 1024);
    assert.deepEqual(await probe(() => new Response(bytes, { status })), expected);

    // A complete, otherwise acceptable envelope precedes overflowing whitespace.
    // No length header is present. Cancellation may stay pending after the refusal.
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) controller.enqueue(bytes);
          else if (pulls === 2) controller.enqueue(Uint8Array.of(32));
          else controller.close();
        },
        cancel() {
          cancelled = true;
          return new Promise(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    assert.deepEqual(await probe(() => new Response(stream, { status })), {
      state: "miss",
      reason: "oversized /up response",
    });
    assert.equal(pulls, 2);
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  }
});

test("readiness: empty and absent bodies are misses", async () => {
  for (const body of ["", null]) {
    assert.deepEqual(await probe(() => new Response(body)), {
      state: "miss",
      reason: "unreachable (SyntaxError)",
    });
  }
});

test("readiness: errors, bad status, unready envelopes and missing identity are misses", async () => {
  for (const answer of [
    () => {
      throw new TypeError("fetch failed");
    },
    () => ({ status: 503, body: healthy() }),
    () => ({ body: { ...healthy(), db: "error" } }),
    () => ({ body: { ...healthy(), pending_migrations: 1 } }),
    () => ({ body: { ...healthy(), status: "down" } }),
    () => ({ body: { ...healthy(), revision: undefined } }),
    () => ({ body: "not json" }),
  ]) {
    assert.equal((await probe(answer)).state, "miss");
  }
});

// Separate UTC and monotonic clocks; all I/O latency advances elapsed time.
function harness({
  probes = () => ({ state: "ok" }),
  rates = () => ({ verdict: "pass" }),
  probeSeconds = () => 0,
  rateSeconds = () => 0,
  wallOffset = () => 0,
  sleepSeconds = (seconds) => seconds,
} = {}) {
  const started = Date.parse("2026-11-01T12:00:00Z");
  let elapsed = 0;
  const calls = { probe: 0, rate: [], rateAt: [], probeAt: [], sleeps: 0, log: [] };
  const deps = {
    now: () => new Date(started + elapsed * 1000 + wallOffset(elapsed) * 1000),
    monotonicNow: () => 42_000 + elapsed * 1000,
    sleep: async (seconds) => {
      calls.sleeps += 1;
      elapsed += sleepSeconds(seconds);
    },
    log: (line) => calls.log.push(line),
    probe: async () => {
      calls.probeAt.push(elapsed);
      calls.probe += 1;
      elapsed += probeSeconds(calls.probe);
      return probes(calls.probe);
    },
    errorRate: async (config) => {
      calls.rateAt.push(elapsed);
      calls.rate.push(config);
      elapsed += rateSeconds(calls.rate.length);
      return rates(calls.rate.length);
    },
  };
  return { deps, calls, elapsed: () => elapsed };
}

const config = {
  origin: "https://togetherweown.com",
  versionId: PROMOTED,
  workerName: "two-web-next-production",
  accountId: "fixture-account",
  apiToken: "fixture-only",
};

test("a healthy release passes after 30 minutes of minute probes and five-minute rate checks", async () => {
  const { deps, calls } = harness();
  const result = await watchProduction(config, deps);
  assert.equal(result.verdict, "pass");
  assert.equal(calls.probe, 31);
  assert.equal(calls.sleeps, 30);
  // Every five minutes, plus the final judgment at the deadline.
  assert.equal(calls.rate.length, 6);
  assert.equal(result.judged, 6);
  const [first] = calls.rate;
  assert.equal(first.versionId, PROMOTED);
  assert.equal(first.scriptName, "two-web-next-production");
  assert.equal(first.threshold, WATCH_DEFAULTS.threshold);
  assert.equal(first.minRequests, WATCH_DEFAULTS.minRequests);
  assert.equal(first.windowStartIso, "2026-11-01T12:00:00.000Z");
  assert.equal(first.soakSeconds, 0);
  assert.equal(first.attempts, 1);
});

test("watch scheduling stays anchored despite realistic probe and query latency", async () => {
  const { deps, calls, elapsed } = harness({
    probeSeconds: () => 9,
    rateSeconds: () => 20,
  });
  const result = await watchProduction(config, deps);
  assert.deepEqual(calls.rateAt, [309, 609, 909, 1209, 1509, 1809]);
  assert.deepEqual(
    calls.probeAt,
    Array.from({ length: 31 }, (_, n) => n * 60),
  );
  assert.equal(result.verdict, "pass");
  assert.equal(result.judged, 6);
  assert.equal(result.missed, 0);
  assert.equal(elapsed(), 1829, "only the final probe/query latency extends completion");
});

test("early timer wakes cannot duplicate readiness slots or accelerate a three-miss breach", async () => {
  for (const sleepSeconds of [
    // Node truncates fractional milliseconds and clamps delays below 1ms.
    (seconds) => Math.max(1, Math.trunc(seconds * 1000)) / 1000,
    (seconds) => Math.max(0.001, seconds - 0.01),
  ]) {
    for (const failing of [false, true]) {
      const { deps, calls, elapsed } = harness({
        sleepSeconds,
        probeSeconds: () => 0.0001,
        probes: (n) => (failing && n >= 5 ? { state: "miss", reason: "x" } : { state: "ok" }),
      });
      const result = await watchProduction(config, deps);
      assert.deepEqual(
        calls.probeAt.map((seconds) => Math.floor(seconds / 60)),
        Array.from({ length: failing ? 7 : 31 }, (_, n) => n),
        "every probe uses a distinct eligible minute slot, even after an early wake",
      );
      if (failing) {
        assert.equal(result.verdict, "breach");
        assert.equal(result.reason, "readiness");
        assert.ok(calls.probeAt.at(-1) >= 360, "three misses cannot breach before slot six");
      } else {
        assert.equal(result.verdict, "pass");
        assert.equal(result.judged, 6);
        assert.equal(result.missed, 0);
        assert.ok(elapsed() >= 1800, "an early final wake cannot shorten the watch");
        assert.ok(elapsed() < 1800.01, "early wakes do not restart or drift the watch");
      }
    }
  }
});

test("analytics-only wakes do not count as extra readiness opportunities", async () => {
  const { deps, calls } = harness({
    probes: (n) => (n >= 2 ? { state: "miss", reason: "x" } : { state: "ok" }),
  });
  const result = await watchProduction(
    { ...config, durationSeconds: 180, errorRateEverySeconds: 45 },
    deps,
  );
  assert.equal(result.verdict, "breach");
  assert.equal(result.reason, "readiness");
  assert.deepEqual(calls.probeAt, [0, 60, 120, 180]);
  assert.deepEqual(calls.rateAt, [45, 90, 135]);
});

test("analytics latency cannot consume an unprobed readiness deadline", async () => {
  for (const failing of [true, false]) {
    const { deps, calls, elapsed } = harness({
      probes: (n) => (failing && n >= 2 ? { state: "miss", reason: "x" } : { state: "ok" }),
      rateSeconds: () => 20,
    });
    const result = await watchProduction(
      { ...config, durationSeconds: 180, errorRateEverySeconds: 45 },
      deps,
    );
    assert.equal(result.verdict, failing ? "breach" : "pass");
    assert.deepEqual(calls.probeAt, [0, 65, 120, 180]);
    assert.deepEqual(calls.rateAt, failing ? [45, 90, 135] : [45, 90, 135, 180]);
    if (failing) {
      assert.equal(result.reason, "readiness");
      assert.equal(result.judged, 3);
      assert.equal(elapsed(), 180);
    } else {
      assert.equal(result.judged, 4);
      assert.equal(result.missed, 0);
      assert.equal(elapsed(), 200, "only the final query latency extends completion");
    }
  }
});

test("wall-clock corrections cannot shorten or restart the actual watch", async () => {
  for (const correction of [3600, -3600]) {
    const { deps, calls, elapsed } = harness({
      wallOffset: (seconds) => (seconds >= 120 ? correction : 0),
    });
    const result = await watchProduction(config, deps);
    assert.equal(result.verdict, "pass");
    assert.equal(elapsed(), 1800);
    assert.equal(calls.probe, 31);
    assert.deepEqual(calls.rateAt, [300, 600, 900, 1200, 1500, 1800]);
    assert.ok(calls.rate.every((rate) => rate.windowStartIso === "2026-11-01T12:00:00.000Z"));
  }
});

test("missed periodic opportunities remain incomplete despite later successful queries", async () => {
  for (const delay of [700, 2000]) {
    const { deps, calls } = harness({
      rateSeconds: (n) => (n === 1 ? delay : 0),
    });
    const result = await watchProduction(config, deps);
    assert.equal(result.verdict, "insufficient");
    assert.equal(result.judged + result.missed, 6);
    assert.equal(result.missed, delay === 700 ? 1 : 4);
    assert.equal(calls.rate.length, result.judged, "never backfill missed slots with query bursts");
    assert.ok(calls.log.some((line) => line.includes("scheduled error-rate opportunities missed")));
    assert.ok(!calls.log.some((line) => line.includes("post-deploy watch passed")));
  }
});

test("probe overruns also account for unavailable scheduled analytics opportunities", async () => {
  const { deps, calls } = harness({ probeSeconds: (n) => (n === 2 ? 1000 : 0) });
  const result = await watchProduction(config, deps);
  assert.equal(result.verdict, "insufficient");
  assert.equal(result.missed, 2);
  assert.equal(result.judged, 4);
  assert.deepEqual(calls.rateAt, [1060, 1200, 1500, 1800]);
});

test("a non-aligned duration retains one final opportunity at the original deadline", async () => {
  const { deps, calls, elapsed } = harness();
  const result = await watchProduction({ ...config, durationSeconds: 650 }, deps);
  assert.equal(result.verdict, "pass");
  assert.equal(result.missed, 0);
  assert.deepEqual(calls.rateAt, [300, 600, 650]);
  assert.equal(elapsed(), 650);
});

test("a later breach or supersession still takes priority over missed opportunities", async () => {
  for (const state of ["breach", "superseded"]) {
    const { deps, calls } = harness({
      rateSeconds: (n) => (n === 1 ? 700 : 0),
      rates: (n) => ({ verdict: state === "breach" && n === 2 ? "fail" : "pass" }),
      probes: (n) =>
        state === "superseded" && n === 7
          ? { state: "superseded", reason: "other" }
          : { state: "ok" },
    });
    assert.equal((await watchProduction(config, deps)).verdict, state);
    assert.ok(calls.probeAt.at(-1) < 1800);
  }
});

test("three consecutive readiness misses breach; a single miss does not", async () => {
  const blip = harness({
    probes: (n) => (n === 4 ? { state: "miss", reason: "x" } : { state: "ok" }),
  });
  assert.equal((await watchProduction(config, blip.deps)).verdict, "pass");
  const down = harness({
    probes: (n) => (n >= 4 ? { state: "miss", reason: "x" } : { state: "ok" }),
  });
  const result = await watchProduction(config, down.deps);
  assert.deepEqual(
    { verdict: result.verdict, reason: result.reason },
    { verdict: "breach", reason: "readiness" },
  );
  assert.equal(down.calls.probe, 6);
});

test("an error-rate fail verdict breaches at once", async () => {
  const { deps, calls } = harness({
    rates: (n) => (n === 2 ? { verdict: "fail" } : { verdict: "pass" }),
  });
  const result = await watchProduction(config, deps);
  assert.deepEqual(
    { verdict: result.verdict, reason: result.reason },
    { verdict: "breach", reason: "error-rate" },
  );
  assert.equal(calls.rate.length, 2);
});

test("analytics errors warn but never roll back; insufficient samples pass", async () => {
  const errors = harness({ rates: () => ({ verdict: "error" }) });
  const result = await watchProduction(config, errors.deps);
  assert.equal(result.verdict, "pass");
  assert.equal(result.judged, 0);
  assert.ok(errors.calls.log.some((line) => line.includes("no error-rate judgment succeeded")));
  const quiet = harness({ rates: () => ({ verdict: "insufficient" }) });
  assert.equal((await watchProduction(config, quiet.deps)).verdict, "pass");
});

test("the Auth watch requires a measured zero-error verdict over the full window", async () => {
  const auth = {
    ...config,
    ...configFromEnv({ WATCH_REQUIRE_ZERO_ERRORS: "true", PROMOTED_VERSION_ID: PROMOTED }),
  };
  const good = harness();
  assert.equal((await watchProduction(auth, good.deps)).verdict, "pass");
  assert.equal(good.calls.rate.at(-1).threshold, 0);
  assert.equal(good.calls.rate.at(-1).minRequests, 1);
  for (const verdict of ["error", "insufficient", "fail"]) {
    const watch = harness({ rates: (n) => ({ verdict: n === 6 ? verdict : "pass" }) });
    const result = await watchProduction(auth, watch.deps);
    assert.equal(result.verdict, verdict === "fail" ? "breach" : "insufficient");
  }
});

test("a superseded release stands down without a verdict on it", async () => {
  const { deps, calls } = harness({
    probes: (n) => (n === 3 ? { state: "superseded", reason: "other" } : { state: "ok" }),
  });
  assert.equal((await watchProduction(config, deps)).verdict, "superseded");
  assert.equal(calls.probe, 3);
});

test("a malformed promoted id refuses before any probe", async () => {
  const { deps, calls } = harness();
  await assert.rejects(
    watchProduction({ ...config, versionId: "x;id" }, deps),
    /PROMOTED_VERSION_ID must be a Worker Version ID/,
  );
  assert.equal(calls.probe, 0);
});

test("CLI config errors fail without writing breach=true", () => {
  const output = join(mkdtempSync(join(tmpdir(), "watch-")), "out");
  const result = spawnSync(process.execPath, ["ci/post-deploy-watch.mjs"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, PROMOTED_VERSION_ID: PROMOTED },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required/);
  let written = "";
  try {
    written = readFileSync(output, "utf8");
  } catch {
    written = "";
  }
  assert.ok(!written.includes("breach=true"));
});

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("deploy-production watches for 30 minutes and rolls back on a breach or failed verification", () => {
  const workflow = read("../.github/workflows/deploy-production.yml");
  const job = (name, next) =>
    workflow.slice(workflow.indexOf(`\n  ${name}:\n`), workflow.indexOf(`\n  ${next}:\n`));
  const deploy = job("deploy-production", "post-deploy-watch");
  assert.match(
    deploy,
    /promoted_version_id: \$\{\{ steps\.reissue\.outputs\.version_id \|\| steps\.gradual\.outputs\.promoted-version-id \}\}/,
  );
  assert.match(deploy, /verify_outcome: \$\{\{ steps\.verify\.outcome \}\}/);
  assert.match(deploy, /- name: Verify public routes on the promoted version\n {8}id: verify\n/);
  const watch = job("post-deploy-watch", "auto-rollback");
  assert.match(watch, /needs: \[preflight, deploy-production\]/);
  // The candidate stays live at 100% even when a later deploy step fails
  // (for example the proof upload), so the watch still starts: it gates on
  // the verification outcome, not on the deploy job's success.
  assert.match(watch, /!cancelled\(\)/);
  assert.match(watch, /needs\.deploy-production\.outputs\.verify_outcome == 'success'/);
  // main-ci, not production: the watch must start with no second approval
  // and performs no mutation, so it reads only the main-only analytics token.
  assert.match(watch, /\n {4}environment: main-ci\n/);
  assert.match(watch, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CF_ANALYTICS_READ_TOKEN \}\}/);
  assert.match(watch, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ vars\.CF_RUM_ACCOUNT_ID \}\}/);
  assert.ok(!/PRODUCTION_CLOUDFLARE/.test(watch), "the watch never sees the deployment token");
  assert.match(watch, /run: node ci\/post-deploy-watch\.mjs\n/);
  assert.match(watch, /breach: \$\{\{ steps\.watch\.outputs\.breach \}\}/);
  assert.match(watch, /verdict: \$\{\{ steps\.watch\.outputs\.verdict \}\}/);
  // Tip checkout: an older candidate cannot skip the watch with a script
  // that lacks this mode.
  assert.match(watch, /ref: \$\{\{ github\.sha \}\}/);
  const rollback = job("auto-rollback", "restore-observability-after-watch");
  assert.match(
    rollback,
    /uses: TogetherWeOwn\/two-web-next\/\.github\/workflows\/rollback-production\.yml@38581ef492f5c972969f5dfada396a9f0e2ee989\n/,
  );
  assert.match(rollback, /environment: production\n/);
  assert.match(rollback, /version_id: \$\{\{ needs\.preflight\.outputs\.rollback_version_id \}\}/);
  assert.match(rollback, /ref: \$\{\{ needs\.preflight\.outputs\.sha \}\}/);
  assert.match(
    rollback,
    /expected_current_version_id: \$\{\{ needs\.deploy-production\.outputs\.promoted_version_id \}\}/,
  );
  assert.match(rollback, /needs\.deploy-production\.outputs\.verify_outcome == 'failure'/);
  assert.match(rollback, /needs\.deploy-production\.outputs\.reissue_outcome == 'failure'/);
  assert.match(rollback, /needs\.post-deploy-watch\.outputs\.breach == 'true'/);
  assert.match(deploy, /run: node workflow-tip\/ci\/production-observability\.mjs capture/);
  assert.match(deploy, /run: node workflow-tip\/ci\/production-observability\.mjs restore\n/);
  const restore = job("restore-observability-after-watch", "release");
  assert.match(
    restore,
    /needs: \[preflight, deploy-production, post-deploy-watch, auto-rollback\]/,
  );
  assert.match(restore, /needs\.post-deploy-watch\.outputs\.breach == 'true'/);
  assert.match(restore, /\n {4}environment: production\n/);
  assert.match(restore, /group: production-worker-mutation/);
  assert.match(restore, /run: node ci\/production-observability\.mjs restore-after-rollback/);
  assert.match(rollback, /!cancelled\(\)/);
  // Explicit least-privilege map, never `secrets: inherit`: the two
  // production Environment secrets this leg needs, plus the webhook key
  // for the production rollback notify step.
  assert.ok(!/secrets: inherit/.test(rollback), "auto-rollback must not inherit every secret");
  assert.match(
    rollback,
    /PRODUCTION_CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.PRODUCTION_CLOUDFLARE_API_TOKEN \}\}/,
  );
  assert.match(
    rollback,
    /PRODUCTION_CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.PRODUCTION_CLOUDFLARE_ACCOUNT_ID \}\}/,
  );
  assert.match(
    rollback,
    /PAPERCLIP_DEPLOY_WEBHOOK_SECRET: \$\{\{ secrets\.PAPERCLIP_DEPLOY_WEBHOOK_SECRET \}\}/,
  );
  // The release tags only after the watch passed: a superseded watch stands
  // down successfully without judging the candidate, so it is never tagged.
  assert.match(workflow, /needs: \[preflight, deploy-production, post-deploy-watch\]\n/);
  assert.match(workflow, /needs\.post-deploy-watch\.outputs\.verdict == 'pass'/);
  assert.equal(WATCH_DEFAULTS.durationSeconds, 1800);
});
