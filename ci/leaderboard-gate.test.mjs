import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";

const root = new URL("..", import.meta.url).pathname;
const proof = { "x-leaderboard-hides": "website+discord+analytics+support" };

test("the gate reads the bot database and server of the production site", () => {
  const gate = readConfig({ config: join(root, "edge/wrangler.leaderboard-gate.jsonc") });
  const site = readConfig({ config: join(root, "web/wrangler.production.jsonc") });
  assert.deepEqual(
    gate.hyperdrive,
    site.hyperdrive.filter(({ binding }) => binding === "BOT_DB"),
  );
  assert.equal(gate.vars.DISCORD_GUILD_ID, site.vars.DISCORD_GUILD_ID);
});

// No bot database answers here, so none of these counts as from before the bot's 0511.
// test/kit-members-postgres.test.ts has one.
test("the gate passes only answers that say every hide was applied", async (t) => {
  const { outputFiles } = await build({
    entryPoints: [join(root, "edge/leaderboard-gate-worker.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["workerd"],
    external: ["cloudflare:*"],
  });
  let serving;
  const gate = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0].text,
      compatibilityDate: "2026-09-29",
      compatibilityFlags: ["nodejs_compat"],
      serviceBindings: { ORIGIN: async () => serving() },
      hyperdrives: { BOT_DB: "postgres://nobody:nobody@127.0.0.1:1/none" },
      bindings: { DISCORD_GUILD_ID: "1" },
    }),
  );
  t.after(() => gate.dispose());
  const named = (headers) => () =>
    new Response("<li>Hidden Member</li>", { headers: { "set-cookie": "session=1", ...headers } });
  const withheld = {
    "a version from before the hides": named({}),
    "a version that lacks one of the hides": named({
      "x-leaderboard-hides": "website+discord+analytics",
    }),
    "a cacheable answer without proof": named({ "cache-control": "public, max-age=600" }),
    "an error page without proof": () => new Response("Hidden Member", { status: 500 }),
    "a redirect without proof": () =>
      new Response(null, { status: 302, headers: { location: "/members/1" } }),
    "a website that cannot answer": () => {
      throw new Error("down");
    },
  };
  for (const path of ["", "?scope=relative", "?board=sparks", "/__data.json"]) {
    const ask = () =>
      gate.dispatchFetch(`https://togetherweown.com/leaderboards/members${path}`, {
        redirect: "manual",
      });
    for (const [name, answer] of Object.entries(withheld)) {
      serving = answer;
      const response = await ask();
      assert.equal(response.status, 503, name);
      assert.equal(response.headers.get("cache-control"), "private, no-store", name);
      assert.equal(response.headers.get("x-leaderboard-gate"), "withheld", name);
      assert.equal(response.headers.get("location"), null, name);
      // The viewer's own replaced session, so a withheld page does not sign them out.
      const sent = (
        await Promise.resolve()
          .then(answer)
          .catch(() => null)
      )?.headers.getSetCookie();
      assert.deepEqual(response.headers.getSetCookie(), sent ?? [], name);
      assert.doesNotMatch(await response.text(), /Hidden Member/, name);
    }
    serving = named(proof);
    const passed = await ask();
    assert.equal(passed.status, 200);
    assert.equal(passed.headers.get("x-leaderboard-gate"), "passed");
    assert.equal(passed.headers.get("set-cookie"), "session=1");
    assert.equal(await passed.text(), "<li>Hidden Member</li>");
  }
});

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const COMMIT = "a".repeat(40);

// Cloudflare stands in as a file that says whether the gate is attached. Every
// step that changes production is logged with it.
const record = 'echo "$1 $([ -e "$T/gate" ] && echo gated || echo OPEN)" >> "$T/steps"';
const stubs = {
  npx: `step() { ${record}; }
case "$*" in
  "wrangler deploy --config edge/wrangler.leaderboard-gate.jsonc") [ -z "$ATTACH_FAILS" ] || exit 1; touch "$T/gate" ;;
  *leaderboard-gate*|*delete*) rm -f "$T/gate" ;;
  "wrangler deployments list"*) echo '[{"created_on":"2026-12-25","versions":[{"version_id":"${OLD}","percentage":100}]}]' ;;
  "wrangler versions list"*) echo '[{"id":"${OLD}","annotations":{"workers/tag":"${"b".repeat(40)}-1-1"}}]' ;;
  "wrangler versions deploy --config wrangler.jobs.jsonc"*) step "jobs ${NEW}@100" ;;
  "wrangler versions deploy"*) step "$(grep -oE '[0-9a-f-]{36}@[0-9]+' <<<"$*" | tr '\\n' ' ')" ;;
  "wrangler rollback"*) step "rollback ${OLD}" ;;
esac`,
  curl: `for url; do :; done
case "$*" in
  *--dump-header*) if [ -n "$CUSTOM_HEADERS" ]; then printf '%b' "$CUSTOM_HEADERS"
    elif [ -e "$T/gate" ] && [ "\${url#*com}" != "$BYPASS" ]; then
      printf 'HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: withheld\\r\\n'
    else printf 'HTTP/2 302 \\r\\nlocation: /auth/discord\\r\\n'; fi ;;
  *'Cloudflare-Workers-Version-Overrides: two-web-next-production="${NEW}"'*/leaderboards/discord-sync)
    tail -1 "$T/steps" | grep -q "${NEW}@" && [ "$BOT" != down ] || exit 22
    if [ -n "\${BOT_HEADERS+x}" ]; then printf '%b' "$BOT_HEADERS"
    elif [ -n "\${BOT_VERSION-${NEW}}" ]; then printf 'HTTP/2 200 \\r\\nX-Worker-Version-Id: %s\\r\\n\\r\\n' "\${BOT_VERSION-${NEW}}"
    else printf 'HTTP/2 200 \\r\\n\\r\\n'; fi
    echo "\${BOT-{\\"list\\":null\\}}" ;;
esac`,
  git: `echo ${COMMIT}`,
  node: `step() { ${record}; }
case "$*" in
  "-e "*) echo now ;;
  *"db-migrate.mjs apply") step migrate ;;
  *"clean-checkout.mjs"*|*"alert-writers.mjs"*) cat >/dev/null; exit 0 ;;
  "ci/web-release.mjs step "*) echo "$5" > "$4"; shift 6; exec "$@" ;;
  "ci/web-release.mjs back "*) exec npx wrangler rollback "$(cat "$4")" --name two-web-next-production --yes ;;
  "ci/web-release.mjs jobs "*) shift 5; exec "$@" ;;
  "ci/web-release.mjs "*) exit 0 ;;
  *"web-secret-updates.mjs"*|*"check-production-secrets.mjs"*|*"check-jobs-secrets.mjs"*) cat >/dev/null; exit 0 ;;
  *"--capture-rollback-target") cat >/dev/null; echo ${OLD} ;;
  *"--resolve-tag"*) cat >/dev/null; echo ${NEW} ;;
  "bin/smoke.mjs "*) ! { [ -n "$SMOKE_FAILS" ] && tail -1 "$T/steps" | grep -q "${NEW}@50"; } ;;
esac`,
  npm: "",
  sleep: "",
  timeout: `shift; exec "$@"`,
};

function run(t, command, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "leaderboard-gate-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [name, body] of Object.entries(stubs))
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const { status, stderr } = spawnSync("bash", command, {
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
  const log = join(dir, "steps");
  return {
    ok: status === 0,
    steps: existsSync(log) ? readFileSync(log, "utf8").trim().split(/ *\n/) : [],
    gated: existsSync(join(dir, "gate")),
    stderr,
  };
}
const deploy = ["scripts/deploy.sh", COMMIT];

test("a deploy attaches the gate before it migrates and leaves it through a rollback", (t) => {
  const steps = [
    "migrate gated",
    `${OLD}@100 ${NEW}@0  gated`,
    `${OLD}@95 ${NEW}@5  gated`,
    `${OLD}@50 ${NEW}@50  gated`,
  ];
  const done = run(t, deploy);
  assert.ok(done.ok, done.stderr);
  assert.deepEqual(done.steps, [...steps, `${NEW}@100  gated`, `jobs ${NEW}@100 gated`]);
  assert.ok(done.gated);

  const failed = run(t, deploy, { SMOKE_FAILS: "1" });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.steps, [...steps, `rollback ${OLD} gated`]);
  assert.ok(failed.gated);
});

test("a deploy stops before the migration unless the gate answers every address", (t) => {
  for (const env of [
    { ATTACH_FAILS: "1" },
    { BYPASS: "/leaderboards/members?board=sparks" },
    { BYPASS: "/leaderboards/members/__data.json" },
    { BYPASS: "/leaderboards/%6Dembers" },
  ]) {
    const stopped = run(t, deploy, env);
    assert.equal(stopped.ok, false);
    assert.deepEqual(stopped.steps, []);
  }
  assert.equal(run(t, ["scripts/leaderboard-gate.sh", "verify"]).ok, false);
});

test("verify rejects cached waiting/passed/withheld responses and cacheable passed responses", (t) => {
  const rejected = [
    [
      "waiting with age",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nAge: 1\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "waiting with HIT",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: HIT\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "waiting with STALE",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: STALE\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "waiting with REVALIDATED",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: REVALIDATED\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "waiting with UPDATING",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: UPDATING\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "passed public max-age",
      "HTTP/2 200 \\r\\nCache-Control: public, max-age=60\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed public s-maxage",
      "HTTP/2 200 \\r\\nCache-Control: public, s-maxage=30\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    ["passed missing cache-control", "HTTP/2 200 \\r\\nX-Leaderboard-Gate: passed\\r\\n"],
    [
      "passed private max-age",
      "HTTP/2 200 \\r\\nCache-Control: private, max-age=60\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed private no-store plus max-age",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store, max-age=1\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed private no-store plus stale-while-revalidate",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store, stale-while-revalidate=60\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed private no-store plus stale-if-error",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store, stale-if-error=60\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed split cache-control with public",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCache-Control: public\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed with age",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nAge: 5\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed with HIT",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: HIT\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "withheld with age",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nAge: 1\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
    [
      "withheld with HIT",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: HIT\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
    [
      "withheld with 200",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
    [
      "withheld public",
      "HTTP/2 503 \\r\\nCache-Control: public, max-age=60\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
    ["missing gate header", "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\n"],
    [
      "conflicting gate headers",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: passed\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
  ];
  for (const [label, headers] of rejected) {
    const res = run(t, ["scripts/leaderboard-gate.sh", "verify"], { CUSTOM_HEADERS: headers });
    assert.equal(res.ok, false, label);
  }
  const accepted = [
    [
      "passed private no-store",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "passed no-store private DYNAMIC",
      "HTTP/2 200 \\r\\nCache-Control: no-store, private\\r\\nCF-Cache-Status: DYNAMIC\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "waiting private no-store BYPASS",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: BYPASS\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "withheld 503 private no-store MISS",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: MISS\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
  ];
  for (const [label, headers] of accepted) {
    const res = run(t, ["scripts/leaderboard-gate.sh", "verify"], { CUSTOM_HEADERS: headers });
    assert.equal(res.ok, true, `${label}: ${res.stderr}`);
  }
});

test("no visitor gets a version until it reads the bot's proof that its boards are withheld", (t) => {
  // Before the bot's migration the version fails, and an app without the route answers 404.
  const unsafe = ["down", "", "null", "{}", '{"list":false}', '{"error":"x"}', "<h1>Lobby</h1>"];
  for (const BOT of unsafe) {
    const stopped = run(t, deploy, { BOT });
    assert.equal(stopped.ok, false, BOT);
    assert.deepEqual(
      stopped.steps,
      ["migrate gated", `${OLD}@100 ${NEW}@0  gated`, `rollback ${OLD} gated`],
      BOT,
    );
    assert.ok(stopped.gated);
  }
  assert.ok(run(t, deploy, { BOT: '{"list":"2026-12-20T09:00:00.000000Z"}' }).ok);
});

test("bot probe rejects fallback routing to an older version or missing/duplicate version headers", (t) => {
  const valid = '{"list":"2026-12-20T09:00:00.000000Z"}';
  for (const [label, extra] of [
    ["previous live version answered", { BOT: valid, BOT_VERSION: OLD }],
    ["missing version header", { BOT: valid, BOT_VERSION: "" }],
    [
      "duplicate conflicting version headers",
      {
        BOT: valid,
        BOT_HEADERS: `HTTP/2 200 \\r\\nX-Worker-Version-Id: ${OLD}\\r\\nX-Worker-Version-Id: ${NEW}\\r\\n\\r\\n`,
      },
    ],
  ]) {
    const stopped = run(t, deploy, extra);
    assert.equal(stopped.ok, false, label);
    assert.deepEqual(
      stopped.steps,
      ["migrate gated", `${OLD}@100 ${NEW}@0  gated`, `rollback ${OLD} gated`],
      label,
    );
    assert.ok(stopped.gated);
  }
});

const systemTool = (name) =>
  ["/usr/bin", "/bin"].map((dir) => join(dir, name)).find((path) => existsSync(path));

function runMinimal(t, command, { omit = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "leaderboard-gate-min-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const bashPath = systemTool("bash");
  assert.ok(bashPath, "bash must exist");
  for (const name of ["bash", "dirname", "tr"]) {
    if (omit.includes(name)) continue;
    const found = systemTool(name);
    assert.ok(found, `${name} must exist`);
    symlinkSync(found, join(bin, name));
  }
  if (!omit.includes("curl")) {
    writeFileSync(
      join(bin, "curl"),
      `#!${bashPath}
echo "$*" >> "$T/curl-calls"
if [ -n "$CUSTOM_HEADERS" ]; then
  printf '%b' "$CUSTOM_HEADERS"
  exit 0
fi
exit 22
`,
      { mode: 0o755 },
    );
  }
  if (!omit.includes("sleep")) {
    writeFileSync(join(bin, "sleep"), `#!${bashPath}\n`, { mode: 0o755 });
  }
  const result = spawnSync(bashPath, command, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: bin,
      T: dir,
      ...env,
    },
  });
  const callsPath = join(dir, "curl-calls");
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    curlCalls: existsSync(callsPath)
      ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).length
      : 0,
    gated: existsSync(join(dir, "gate")),
  };
}

test("verify works with a minimal PATH (no sed, wc, or grep)", (t) => {
  const accepted = [
    [
      "passed private no-store",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "waiting private no-store BYPASS",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: BYPASS\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "withheld 503 private no-store MISS",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: MISS\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
  ];
  for (const [label, headers] of accepted) {
    const res = runMinimal(t, ["scripts/leaderboard-gate.sh", "verify"], {
      env: { CUSTOM_HEADERS: headers },
    });
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
  }

  const rejected = [
    [
      "waiting with age",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nAge: 1\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "waiting with HIT",
      "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nCF-Cache-Status: HIT\\r\\nX-Leaderboard-Gate: waiting\\r\\n",
    ],
    [
      "passed public max-age",
      "HTTP/2 200 \\r\\nCache-Control: public, max-age=60\\r\\nX-Leaderboard-Gate: passed\\r\\n",
    ],
    [
      "conflicting gate headers",
      "HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: passed\\r\\nX-Leaderboard-Gate: withheld\\r\\n",
    ],
  ];
  for (const [label, headers] of rejected) {
    const res = runMinimal(t, ["scripts/leaderboard-gate.sh", "verify"], {
      env: { CUSTOM_HEADERS: headers },
    });
    assert.equal(res.status, 1, `${label}: ${res.stderr}`);
  }
});

test("missing required tools fail closed immediately with exit 127 and zero curl calls", (t) => {
  const cachedWaiting =
    "HTTP/2 200 \\r\\nCache-Control: private, no-store\\r\\nAge: 1\\r\\nX-Leaderboard-Gate: waiting\\r\\n";
  for (const tool of ["dirname", "curl", "tr", "sleep"]) {
    const res = runMinimal(t, ["scripts/leaderboard-gate.sh", "verify"], {
      omit: [tool],
      env: { CUSTOM_HEADERS: cachedWaiting },
    });
    assert.equal(res.status, 127, `verify missing ${tool}`);
    assert.match(
      res.stderr,
      new RegExp(`required tool not found: ${tool}`),
      `verify missing ${tool}`,
    );
    assert.equal(res.curlCalls, 0, `verify missing ${tool} must not invoke curl`);
  }

  const attachMissing = runMinimal(t, ["scripts/leaderboard-gate.sh", "attach"], {
    omit: [],
  });
  assert.equal(attachMissing.status, 127, "attach missing npx");
  assert.match(attachMissing.stderr, /required tool not found: npx/);
  assert.equal(attachMissing.gated, false);
  assert.equal(attachMissing.curlCalls, 0);

  const botMissing = runMinimal(t, ["scripts/leaderboard-gate.sh", "bot", NEW], {
    omit: ["curl"],
  });
  assert.equal(botMissing.status, 127, "bot missing curl");
  assert.match(botMissing.stderr, /required tool not found: curl/);
  assert.equal(botMissing.curlCalls, 0);
});
