const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");

// Runs the real steps of the preview workflows and scripts/preview.sh against a fake
// GitHub and Cloudflare kept in a temporary directory. Each test chooses the order in
// which jobs get the per-PR lock, because GitHub does not guarantee that order.
// Waiting jobs follow GitHub's documented queue rule: by default a new one cancels the
// one already waiting, and `queue: max` keeps them all.
const root = join(__dirname, "..", "..");
const load = (file) =>
  fs.readFileSync(join(root, ".github/workflows", file), "utf8").replace(/^\s*#.*\n/gm, "");
const cleanup = load("preview-cleanup.yml");
const job = (text, name) =>
  text.split(/^(?=  [\w-]+:\n)/m).find((b) => b.startsWith(`  ${name}:\n`));
const JOBS = {
  deploy: load("preview.yml"),
  teardown: job(cleanup, "cleanup_pr"),
  sweep: job(cleanup, "sweep_pr"),
};

const lookup = (path, context) =>
  path.split(".").reduce((value, key) => value?.[key], context) ?? "";
// Job conditions use only these operators, which mean the same in JavaScript.
const starts = (name, github) => {
  const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(JOBS[name])[1];
  const script = condition.replaceAll(".labels.*.name", ".labels.map((label) => label.name)");
  return new Function("github", "contains", `return ${script.trim()}`)(github, (list, item) =>
    list.includes(item),
  );
};
const triggers = {
  deploy: /types: \[(.+)\]/.exec(JOBS.deploy)[1].split(", "),
  teardown: /types: \[(.+)\]/.exec(cleanup)[1].split(", "),
};
const expand = (text, context) =>
  text.replace(/\$\{\{\s*([\w.]+)\s*\}\}/g, (_, path) => lookup(path, context));
function allowed(condition = "", context, failed) {
  if (failed && !condition.includes("failure()")) return false;
  return condition.split("&&").every((term) => {
    if (!term.trim()) return true;
    if (term.trim() === "failure()") return failed;
    const [, path, value] = /^\s*([\w.]+) == '([^']*)'\s*$/.exec(term);
    return lookup(path, context) === value;
  });
}
const steps = (block) =>
  block
    .split(/^ {6}- /m)
    .slice(1)
    .map((step) => ({
      id: /^\s*id: (.+)$/m.exec(step)?.[1],
      if: /^\s*if: (.+)$/m.exec(step)?.[1],
      env: [...(/^ {8}env:\n((?: {10}.*\n)+)/m.exec(step)?.[1] ?? "").matchAll(/^ +(\w+): (.+)$/gm)],
      ref: /^ {10}ref: (.+)$/m.exec(step)?.[1],
      run: (/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m.exec(step) ?? /^ {8}run: (.+)$/m.exec(step))?.[1],
    }))
    .filter((step) => step.run || step.ref);

// The staging token cannot list KV namespaces, so `wrangler delete` fails after deleting.
const STUBS = {
  gh: `f="$WORLD/prs/$3.json"
[ ! -e "$WORLD/github-down" ] || exit 1
case "$2 $*" in
  view*)
    while [ "$1" != --json ]; do shift; done
    jq --arg fields "$2" 'with_entries(select(.key | IN($fields | split(",")[])))' "$f" | jq -r "$4" ;;
  *--remove-label*) jq '.labels -= [{name: "preview"}]' "$f" >"$f.new" && mv "$f.new" "$f" ;;
  *--add-label*) jq '.labels += [{name: "preview"}]' "$f" >"$f.new" && mv "$f.new" "$f" ;;
esac`,
  npx: `case "$2" in
  deploy)
    name=$(cat "$4")
    touch "$WORLD/deploying-$name"
    while [ -e "$WORLD/hold" ] || [ -e "$WORLD/hold-$name" ]; do sleep 0.02; done
    echo "$BUILD" >"$WORLD/workers/$name"
    echo "$SOURCE" >>"$WORLD/deploys-$name" ;;
  delete)
    touch "$WORLD/deleting-$4"
    while [ -e "$WORLD/hold" ] || [ -e "$WORLD/hold-$4" ]; do sleep 0.02; done
    rm "$WORLD/workers/$4" 2>/dev/null || { echo "$4 does not exist" >&2; exit 1; }
    echo "/storage/kv/namespaces failed. Authentication error [code: 10000]" >&2
    exit 1 ;;
esac`,
  curl: `case "$*" in
  *"--request DELETE"*)
    while [ "$#" -gt 1 ]; do
      if [ "$1" = --output ]; then reply=$2; fi
      shift
    done
    name=\${1##*/}
    name=\${name%%\\?*}
    touch "$WORLD/deleting-$name"
    while [ -e "$WORLD/hold" ] || [ -e "$WORLD/hold-$name" ]; do sleep 0.02; done
    if [ -e "$WORLD/delete-reply" ]; then
      { read -r status; cat >"$reply"; } <"$WORLD/delete-reply"
    elif rm "$WORLD/workers/$name" 2>/dev/null; then
      status=200
      echo '{"success":true,"errors":[],"messages":[],"result":null}' >"$reply"
    else
      status=404
      echo '{"success":false,"errors":[{"code":10090,"message":"This Worker does not exist on this account."}]}' >"$reply"
    fi
    printf %s "$status" ;;
  *) echo '{"result":{"subdomain":"fake"}}' ;;
esac`,
  npm: "",
  make: "",
};

function world(t, prs) {
  const dir = fs.mkdtempSync(join(tmpdir(), "preview-"));
  // A failed test can leave jobs running. Stop them before removing the stubs, or they
  // hang or fall through to the real gh, npx and curl.
  const running = new Map();
  let closed = false;
  t.after(async () => {
    closed = true;
    for (const child of running.values()) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await Promise.all(running.keys());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const d of ["bin", "ci", "prs", "scripts", "web", "workers"]) fs.mkdirSync(join(dir, d));
  for (const [name, body] of Object.entries(STUBS)) {
    fs.writeFileSync(join(dir, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  fs.symlinkSync(process.execPath, join(dir, "bin/node"));
  fs.copyFileSync(join(root, "scripts/preview.sh"), join(dir, "scripts/preview.sh"));
  fs.writeFileSync(
    join(dir, "ci/preview-config.mjs"),
    `import fs from "node:fs"; fs.writeFileSync(process.argv[3], process.argv[4]);`,
  );

  const heads = Object.fromEntries(prs.map((number) => [number, "c1"]));
  const pr = (number, state, ...labels) =>
    fs.writeFileSync(
      join(dir, `prs/${number}.json`),
      JSON.stringify({ state, headRefOid: heads[number], labels: labels.map((name) => ({ name })) }),
    );
  for (const number of prs) {
    pr(number, "OPEN", "preview");
    fs.writeFileSync(join(dir, `workers/ts-two-web-next-pr${number}`), "old\n");
  }
  const read = (path) =>
    fs.existsSync(join(dir, path)) ? fs.readFileSync(join(dir, path), "utf8").trim() : null;

  let runs = 0;
  async function bash(script, build, source, stepEnv) {
    if (closed) return { code: 1, outputs: {} };
    const output = join(dir, `output-${++runs}`);
    fs.writeFileSync(output, "");
    const env = {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      TMPDIR: dir,
      WORLD: dir,
      BUILD: build,
      SOURCE: source,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "fake/fake",
      ...stepEnv,
    };
    const child = spawn("bash", ["-eo", "pipefail", "-c", script], { cwd: dir, env, detached: true });
    const exit = new Promise((resolve) => child.on("close", resolve));
    running.set(exit, child);
    const code = await exit;
    running.delete(exit);
    if (closed) return { code: 1, outputs: {} };
    const lines = fs.readFileSync(output, "utf8").trim().split("\n");
    return { code, outputs: Object.fromEntries(lines.map((line) => line.split("="))) };
  }

  const locks = new Map();
  function next(lock) {
    lock.running = lock.waiting.shift();
    lock.running?.start().then(() => next(lock));
  }
  function run(name, number, action = "", github = snapshot(number, action), skip = false) {
    const context = {
      github,
      matrix: { number },
      secrets: { CLOUDFLARE_ACCOUNT_ID: "fake", CLOUDFLARE_API_TOKEN: "fake" },
      steps: {},
    };
    const concurrency = /^( *)concurrency:\n(?:\1 {2}.*\n)+/m.exec(JOBS[name])[0];
    const group = expand(/group: (.+)/.exec(concurrency)[1], context);
    const body = async () => {
      let failed = false;
      let source = "";
      for (const step of steps(JOBS[name])) {
        if (!allowed(step.if, context, failed)) continue;
        if (step.ref) source = expand(step.ref, context);
        if (!step.run) continue;
        const env = Object.fromEntries(step.env.map(([, k, v]) => [k, expand(v, context)]));
        const script = expand(step.run, context);
        const { code, outputs } = await bash(script, `pr${number} ${name}`, source, env);
        if (step.id) context.steps[step.id] = { outputs };
        failed ||= code !== 0;
      }
      return failed ? "failure" : "success";
    };
    return new Promise((resolve) => {
      if (!locks.has(group)) locks.set(group, { waiting: [] });
      const lock = locks.get(group);
      if (!/queue: max/.test(concurrency)) {
        for (const replaced of lock.waiting.splice(0)) replaced.cancel();
      }
      lock.waiting.push({
        start: () => (skip ? Promise.resolve("skipped") : body()).then(resolve),
        cancel: () => resolve("cancelled"),
      });
      if (!lock.running) next(lock);
    });
  }

  // The event GitHub sends carries the PR as it was then, not as it is when a job runs.
  function snapshot(number, action, label) {
    const { state, headRefOid, labels } = JSON.parse(read(`prs/${number}.json`));
    return {
      repository: "fake/fake",
      ref: "refs/heads/main",
      event_name: "pull_request_target",
      event: {
        action,
        label: { name: label },
        pull_request: {
          number,
          state,
          labels,
          head: { sha: headRefOid, repo: { full_name: "fake/fake" } },
        },
      },
    };
  }
  // Changes the PR and returns the event GitHub would send for it.
  function change(number, action, { label, head, ...edit } = {}) {
    const now = JSON.parse(read(`prs/${number}.json`));
    if (head) heads[number] = head;
    const labels = new Set(now.labels.map(({ name }) => name));
    if (action === "labeled") labels.add(label);
    if (action === "unlabeled") labels.delete(label);
    pr(number, edit.state ?? now.state, ...labels);
    return snapshot(number, action, label);
  }

  // Starts what GitHub would start. A workflow-level lock is taken even when its job is
  // then skipped. A job-level lock is not.
  function send(github) {
    const { action, pull_request } = github.event;
    const name = Object.keys(triggers).find((key) => triggers[key].includes(action));
    const skip = !starts(name, github);
    if (skip && !/^concurrency:/m.test(JOBS[name])) return Promise.resolve("skipped");
    return run(name, pull_request.number, action, github, skip);
  }

  const until = async (path, signal) => {
    while (!fs.existsSync(join(dir, path))) await sleep(20, undefined, { signal });
  };

  return {
    dir,
    pr,
    run,
    change,
    send,
    until,
    hold: (number) => fs.writeFileSync(join(dir, `hold-ts-two-web-next-pr${number}`), ""),
    release: (number) => fs.rmSync(join(dir, `hold-ts-two-web-next-pr${number}`)),
    deploys: (number) => read(`deploys-ts-two-web-next-pr${number}`)?.split("\n") ?? [],
    worker: (number) => read(`workers/ts-two-web-next-pr${number}`),
    labels: (number) => JSON.parse(read(`prs/${number}.json`)).labels.map((label) => label.name),
  };
}

for (const [title, name, action] of [
  ["an unlabel that was undone", "teardown", "unlabeled"],
  ["a close that was undone", "teardown", "closed"],
  ["a sweep that listed the PR before it reopened", "sweep", ""],
]) {
  test(`${title} keeps the preview deployed before it got the lock`, async (t) => {
    const w = world(t, [7]);
    assert.equal(await w.run("deploy", 7, "reopened"), "success");
    assert.equal(await w.run(name, 7, action), "success");
    assert.equal(w.worker(7), "pr7 deploy");
    assert.deepEqual(w.labels(7), ["preview"]);
  });
}

for (const [title, name, action, state, ...labels] of [
  ["removing the label", "teardown", "unlabeled", "OPEN"],
  ["closing the PR", "teardown", "closed", "CLOSED", "preview"],
  ["the scheduled retry", "sweep", "", "MERGED", "preview"],
]) {
  test(`${title} deletes the preview and leaves no marker`, async (t) => {
    const w = world(t, [7]);
    w.pr(7, state, ...labels);
    assert.equal(await w.run(name, 7, action), "success");
    assert.equal(w.worker(7), null);
    assert.deepEqual(w.labels(7), []);
  });

  test(`${title} succeeds when the preview is already gone`, async (t) => {
    const w = world(t, [7]);
    fs.rmSync(join(w.dir, "workers/ts-two-web-next-pr7"));
    w.pr(7, state, ...labels);
    assert.equal(await w.run(name, 7, action), "success");
    assert.deepEqual(w.labels(7), []);
  });

  for (const [reason, reply] of [
    ["refuses the token", '403\n{"success":false,"errors":[{"code":10000}]}'],
    ["has an outage", "502\n<html>Bad gateway</html>"],
    ["reports a failure as HTTP 200", '200\n{"success":false,"errors":[]}'],
  ]) {
    test(`${title} fails and keeps the marker when Cloudflare ${reason}`, async (t) => {
      const w = world(t, [7]);
      w.pr(7, state, ...labels);
      fs.writeFileSync(join(w.dir, "delete-reply"), reply);
      assert.equal(await w.run(name, 7, action), "failure");
      assert.equal(w.worker(7), "old");
      assert.deepEqual(w.labels(7), ["preview"]);
    });
  }

  test(`${title} deletes nothing when the PR cannot be read`, async (t) => {
    const w = world(t, [7]);
    w.pr(7, state, ...labels);
    fs.writeFileSync(join(w.dir, "github-down"), "");
    assert.equal(await w.run(name, 7, action), "failure");
    assert.equal(w.worker(7), "old");
  });
}

test("one PR's jobs take turns while another PR's run alongside", {
  timeout: 20_000,
}, async (t) => {
  const w = world(t, [7, 8]);
  w.pr(7, "OPEN");
  w.pr(8, "CLOSED", "preview");
  fs.writeFileSync(join(w.dir, "hold"), "");
  const running = [w.run("teardown", 7, "unlabeled"), w.run("sweep", 8)];
  const deleting = (n) => fs.existsSync(join(w.dir, `deleting-ts-two-web-next-pr${n}`));
  while (!deleting(7) || !deleting(8)) await sleep(20, undefined, { signal: t.signal });

  w.pr(7, "OPEN", "preview");
  running.push(w.run("deploy", 7, "labeled"));
  await sleep(300);
  assert.equal(w.worker(7), "old", "the deploy must wait for the teardown that holds the lock");

  fs.rmSync(join(w.dir, "hold"));
  assert.deepEqual(await Promise.all(running), ["success", "success", "success"]);
  assert.equal(w.worker(7), "pr7 deploy");
  assert.equal(w.worker(8), null);
});

const RELABEL = ["labeled", { label: "preview" }];
const UNLABEL = ["unlabeled", { label: "preview" }];
const UNRELATED = ["labeled", { label: "bug" }];
const CLOSE = ["closed", { state: "CLOSED" }];
const REOPEN = ["reopened", { state: "OPEN" }];
const push = (head) => ["synchronize", { head }];

// Holds PR 7's lock with a real job that has reached Cloudflare.
async function contended(t, holder, number = 7) {
  const w = world(t, [number]);
  w.hold(number);
  const first = w.send(w.change(number, ...holder));
  const doing = holder[0] === "closed" || holder[0] === "unlabeled" ? "deleting" : "deploying";
  await w.until(`${doing}-ts-two-web-next-pr${number}`, t.signal);
  return { w, first };
}

for (const [title, stop] of [
  ["removing the label", UNLABEL],
  ["closing the PR", CLOSE],
]) {
  test(`an unrelated label does not cancel the waiting teardown after ${title}`, {
    timeout: 20_000,
  }, async (t) => {
    const { w, first } = await contended(t, push("c2"));
    const teardown = w.send(w.change(7, ...stop));
    const unrelated = w.send(w.change(7, ...UNRELATED));
    w.release(7);
    assert.deepEqual(await Promise.all([first, teardown, unrelated]), [
      "success",
      "success",
      "skipped",
    ]);
    assert.equal(w.worker(7), null);
    assert.deepEqual(w.labels(7), ["bug"]);
  });
}

test("an unrelated label on a live preview does not redeploy it", async (t) => {
  const w = world(t, [7]);
  assert.equal(await w.send(w.change(7, ...UNRELATED)), "skipped");
  assert.equal(w.worker(7), "old");
});

for (const [title, name] of [
  ["teardown", "teardown"],
  ["scheduled retry", "sweep"],
]) {
  test(`reopening during the ${title} brings the preview back`, {
    timeout: 20_000,
  }, async (t) => {
    const w = world(t, [7]);
    w.hold(7);
    const closed = w.change(7, ...CLOSE);
    const first = name === "sweep" ? w.run("sweep", 7) : w.send(closed);
    await w.until("deleting-ts-two-web-next-pr7", t.signal);
    const deploy = w.send(w.change(7, ...REOPEN));
    w.release(7);
    assert.deepEqual(await Promise.all([first, deploy]), ["success", "success"]);
    assert.equal(w.worker(7), "pr7 deploy");
    assert.deepEqual(w.labels(7), ["preview"]);
  });
}

test("a late scheduled retry does not cancel the deploy waiting after a relabel", {
  timeout: 20_000,
}, async (t) => {
  const { w, first } = await contended(t, UNLABEL);
  const deploy = w.send(w.change(7, ...RELABEL));
  const sweep = w.run("sweep", 7);
  w.release(7);
  assert.deepEqual(await Promise.all([first, deploy, sweep]), ["success", "success", "success"]);
  assert.equal(w.worker(7), "pr7 deploy");
});

test("only the newest push is deployed when pushes wait out of order", {
  timeout: 20_000,
}, async (t) => {
  const { w, first } = await contended(t, push("c2"));
  const older = w.change(7, ...push("c3"));
  const newer = w.change(7, ...push("c4"));
  const waiting = [w.send(newer), w.send(older)];
  w.release(7);
  assert.deepEqual(await Promise.all([first, ...waiting]), ["success", "success", "failure"]);
  assert.deepEqual(w.deploys(7), ["c2", "c4"]);
});

const orders = (list) =>
  list.length < 2
    ? [list]
    : list.flatMap((item, i) => orders(list.toSpliced(i, 1)).map((rest) => [item, ...rest]));

// Every order in which four waiting jobs can reach the lock ends in the same place.
for (const [title, changes, expected] of [
  ["a wanted PR ends on its newest push", [UNLABEL, UNRELATED, RELABEL, push("c3")], "c3"],
  ["a reopened PR ends on its newest push", [CLOSE, UNRELATED, REOPEN, push("c3")], "c3"],
  ["an unlabeled PR ends with no preview", [push("c3"), CLOSE, REOPEN, UNLABEL], null],
  ["a closed PR ends with no preview", [UNLABEL, RELABEL, UNRELATED, CLOSE], null],
]) {
  test(`${title} whatever order its jobs get the lock`, { timeout: 120_000 }, async (t) => {
    const check = async (order) => {
      const { w, first } = await contended(t, push("c2"));
      const events = changes.map((edit) => w.change(7, ...edit));
      const waiting = order.map((i) => w.send(events[i]));
      w.release(7);
      const results = await Promise.all([first, ...waiting]);
      const outcome = `order ${order}: ${results}`;
      assert.equal(w.worker(7), expected && "pr7 deploy", outcome);
      if (expected) assert.equal(w.deploys(7).at(-1), expected, outcome);
    };
    await Promise.all(orders([0, 1, 2, 3]).map(check));
  });
}

test("a crowded lock on one PR does not delay another PR", { timeout: 20_000 }, async (t) => {
  const w = world(t, [7, 8]);
  w.hold(7);
  const busy = [w.send(w.change(7, ...UNLABEL))];
  await w.until("deleting-ts-two-web-next-pr7", t.signal);
  for (const edit of [UNRELATED, RELABEL, push("c2")]) busy.push(w.send(w.change(7, ...edit)));

  assert.equal(await w.send(w.change(8, ...UNLABEL)), "success");
  assert.equal(w.worker(8), null);
  assert.equal(await w.send(w.change(8, ...RELABEL)), "success");
  assert.equal(w.worker(8), "pr8 deploy");
  assert.equal(w.worker(7), "old", "PR 7 is still held");

  w.release(7);
  await Promise.all(busy);
  assert.equal(w.deploys(7).at(-1), "c2");
});
