import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sampleProcesses, startProgress } from "./node22-progress.mjs";

const sentinel = "fixture-private-value-not-for-telemetry";

async function scratch(t) {
  const dir = await mkdtemp(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir(), "node22-progress-"),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function procFixture(root, pid, ppid, children = "", name = sentinel) {
  await mkdir(join(root, `${pid}/task/${pid}`), { recursive: true });
  const fields = Array(22).fill("0");
  Object.assign(fields, { 0: "S", 1: `${ppid}`, 11: "12", 12: "3", 17: "2", 19: "456", 21: "128" });
  await writeFile(join(root, `${pid}/stat`), `${pid} (${name}) ${fields.join(" ")}\n`);
  await writeFile(join(root, `${pid}/task/${pid}/children`), children);
}

test("snapshots expose only numeric resources and state, exclude the sidecar, and cap descendants", async (t) => {
  const root = await scratch(t);
  await procFixture(root, 101, 1, "102 103 104 ", `${sentinel}) tricky (name`);
  await procFixture(root, 102, 101);
  await procFixture(root, 103, 101);
  await procFixture(root, 104, 101);
  const snapshot = sampleProcesses(101, { procRoot: root, selfPid: 102, maxProcesses: 2 });
  assert.deepEqual(snapshot.processes, [
    { pid: 101, ppid: 1, state: "S", cpuTicks: 15, rssPages: 128, threads: 2, startTicks: 456 },
    { pid: 103, ppid: 101, state: "S", cpuTicks: 15, rssPages: 128, threads: 2, startTicks: 456 },
  ]);
  assert.equal(snapshot.truncated, true);
  assert.doesNotMatch(JSON.stringify(snapshot), new RegExp(sentinel));
  await writeFile(join(root, "101/stat"), sentinel.repeat(1000));
  assert.equal(sampleProcesses(101, { procRoot: root }), null);
});

test("production defaults cap cadence, reads, process rows and total output before the job deadline", async (t) => {
  const root = await scratch(t);
  const children = Array.from({ length: 40 }, (_, i) => i + 102);
  await procFixture(root, 101, 1, children.join(" "));
  for (const pid of children) await procFixture(root, pid, 101);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const records = [];
  const stop = startProgress(101, { procRoot: root, write: (line) => records.push(line) });
  t.after(stop);
  assert.equal(records.length, 1);
  t.mock.timers.tick(59999);
  assert.equal(records.length, 1);
  t.mock.timers.tick(1);
  assert.equal(records.length, 2);
  for (let minute = 2; minute <= 45; minute++) t.mock.timers.tick(60000);
  assert.equal(records.length, 43);
  for (const line of records) {
    const record = JSON.parse(line.slice("[node22-progress] ".length));
    assert.equal(record.processes.length, 32);
    assert.equal(record.truncated, true);
    assert.ok(Buffer.byteLength(line) <= 8192);
  }
  assert.ok(Buffer.byteLength(records.join("")) <= 43 * 8192);
  assert.throws(() => sampleProcesses(101, { maxProcesses: 33 }), /bounds/);
  assert.throws(() => startProgress(101, { maxSamples: 44 }), /bounds/);
  assert.throws(() => startProgress(101, { intervalMs: NaN }), /bounds/);
});

test("a controlled hung child yields bounded live evidence without being stopped by the sampler", {
  timeout: 10000,
}, async (t) => {
  const child = spawn(
    process.execPath,
    ["-e", 'console.log("ready"); setInterval(() => {}, 1000)', sentinel],
    {
      env: { ...process.env, DIAGNOSTIC_CANARY: sentinel },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  await once(child.stdout, "data");
  const records = [];
  let complete;
  const sampled = new Promise((resolve) => {
    complete = resolve;
  });
  const stop = startProgress(child.pid, {
    intervalMs: 20,
    maxSamples: 2,
    write: (line) => {
      records.push(line);
      if (records.length === 2) complete();
    },
  });
  t.after(stop);
  await sampled;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(records.length, 2);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  for (const line of records) {
    assert.ok(Buffer.byteLength(line) <= 8192);
    assert.doesNotMatch(line, new RegExp(sentinel));
    const record = JSON.parse(line.slice("[node22-progress] ".length));
    assert.equal(record.rootPid, child.pid);
    assert.equal(record.processes[0].pid, child.pid);
    assert.ok(record.processes[0].threads > 0);
    assert.ok(record.elapsedSeconds >= 0);
  }
  stop();
  stop();
});

test("unavailable proc data produces one fixed message, not raw errors or a lingering timer", async (t) => {
  const root = await scratch(t);
  const records = [];
  const stop = startProgress(99999, {
    procRoot: root,
    intervalMs: 5,
    write: (line) => records.push(line),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(records, ['[node22-progress] {"status":"root-unavailable"}\n']);
  stop();
});

test("PID reuse stops observation instead of reporting an unrelated root", async (t) => {
  const root = await scratch(t);
  await procFixture(root, 101, 1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const records = [];
  const stop = startProgress(101, { procRoot: root, write: (line) => records.push(line) });
  t.after(stop);
  const stat = await readFile(join(root, "101/stat"), "utf8");
  await writeFile(join(root, "101/stat"), stat.replace(" 456 ", " 457 "));
  t.mock.timers.tick(60000);
  t.mock.timers.tick(60000);
  assert.equal(records.length, 2);
  assert.equal(records[1], '[node22-progress] {"status":"root-unavailable"}\n');
});
