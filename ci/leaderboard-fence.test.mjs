import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = new URL("..", import.meta.url).pathname;
const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const COMMIT = "a".repeat(40);
const OLD_COMMIT = "b".repeat(40);

// Cloudflare stands in as two files: which versions serve, and whether the
// fence is attached. Each traffic change records both.
const stubs = {
  npx: `case "$*" in
  "wrangler deploy --config edge/wrangler.leaderboard-fence.jsonc") [ -z "$FENCE_FAILS" ] || exit 1; touch "$T/fence" ;;
  "wrangler delete --config edge/wrangler.leaderboard-fence.jsonc --force") rm "$T/fence" ;;
  "wrangler versions deploy"*|"wrangler rollback"*)
    specs=$(grep -oE '[0-9a-f-]{36}(@[0-9]+)?' <<<"$*" | tr '\\n' ' ')
    echo "$specs$([ -e "$T/fence" ] && echo fenced || echo open)" >> "$T/traffic" ;;
  *wrangler.jobs.jsonc*) [ -z "$ROLLED_BACK_BY_HAND" ] || echo "${OLD} fenced" >> "$T/traffic" ;;
esac`,
  curl: `case "$*" in
  */up) [ -z "$UP_FAILS" ] || exit 22; 
    if tail -1 "$T/traffic" 2>/dev/null | grep -q "^${NEW}@100"; then live="${NEW} ${COMMIT}"; else live="${OLD} ${OLD_COMMIT}"; fi
    echo "{\\"revision\\":{\\"version_id\\":\\"\${live% *}\\",\\"commit\\":\\"\${live#* }\\"}}" ;;
  */leaderboards/members) if [ -e "$T/fence" ]; then printf 'HTTP/2 503\\nx-leaderboard-fence: on\\n'; else echo "HTTP/2 302"; fi ;;
esac`,
  git: `case "$*" in
  "rev-parse HEAD") echo ${COMMIT} ;;
  *"${COMMIT}:src/leaderboards/hidden.ts") [ -z "$NEW_IGNORES_HIDES" ] ;;
  *"${OLD_COMMIT}:src/leaderboards/hidden.ts") [ -n "$LIVE_APPLIES_HIDES" ] ;;
esac`,
  node: `case "$1 $2" in
  "-e "*) exec ${process.execPath} "$@" ;;
  *"--capture-rollback-target") echo ${OLD} ;;
  *"--resolve-tag") echo ${NEW} ;;
  "bin/smoke.mjs "*) ! { [ -n "$SMOKE_FAILS" ] && tail -1 "$T/traffic" | grep -q "${NEW}@50"; } ;;
esac`,
  npm: "",
  sleep: "",
};

function deploy(t, env) {
  const dir = mkdtempSync(join(tmpdir(), "leaderboard-fence-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [name, body] of Object.entries(stubs))
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const run = spawnSync("bash", ["scripts/deploy.sh", COMMIT], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      T: dir,
      CLOUDFLARE_API_TOKEN: "x",
      CLOUDFLARE_ACCOUNT_ID: "x",
      PRODUCTION_DATABASE_URL: "x",
      PRODUCTION_MIGRATION_IDENTITY_SHA256: "x",
      ...env,
    },
  });
  const log = join(dir, "traffic");
  return {
    ok: run.status === 0,
    traffic: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    fenced: existsSync(join(dir, "fence")),
    stderr: run.stderr,
  };
}

const promoted = (state) => [
  `${OLD}@95 ${NEW}@5 ${state}`,
  `${OLD}@50 ${NEW}@50 ${state}`,
  `${NEW}@100 ${state}`,
];

test("a version that ignores hides serves only behind the fence, also after a rollback", (t) => {
  const done = deploy(t, {});
  assert.ok(done.ok, done.stderr);
  assert.deepEqual(done.traffic, promoted("fenced"));
  assert.equal(done.fenced, false, "the new version opens the board again");

  const failed = deploy(t, { SMOKE_FAILS: "1" });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.traffic, [...promoted("fenced").slice(0, 2), `${OLD} fenced`]);
  assert.equal(failed.fenced, true, "the automatic rollback stays withheld");
});

test("an unreadable live version is fenced and a missing fence stops the promotion", (t) => {
  const unknown = deploy(t, { UP_FAILS: "1", LIVE_APPLIES_HIDES: "1" });
  assert.deepEqual(unknown.traffic, promoted("fenced"));

  const unfenced = deploy(t, { FENCE_FAILS: "1" });
  assert.equal(unfenced.ok, false);
  assert.deepEqual(unfenced.traffic, []);
});

test("a live version that applies hides is promoted over and rolled back to in the open", (t) => {
  assert.ok(existsSync(join(root, "src/leaderboards/hidden.ts")), "the script looks for this file");
  assert.deepEqual(deploy(t, { LIVE_APPLIES_HIDES: "1" }).traffic, promoted("open"));
  const failed = deploy(t, { LIVE_APPLIES_HIDES: "1", SMOKE_FAILS: "1" });
  assert.equal(failed.traffic.at(-1), `${OLD} open`);
});

test("the fence stays on while the live version ignores hides", (t) => {
  const reverted = deploy(t, { LIVE_APPLIES_HIDES: "1", NEW_IGNORES_HIDES: "1" });
  assert.ok(reverted.ok, reverted.stderr);
  assert.deepEqual(reverted.traffic, promoted("fenced"));
  assert.equal(reverted.fenced, true, "a revert of the hides ships without the board");

  const raced = deploy(t, { ROLLED_BACK_BY_HAND: "1" });
  assert.equal(raced.ok, false);
  assert.equal(raced.fenced, true, "a hand rollback during the deploy stays withheld");
});
