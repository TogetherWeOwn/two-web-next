#!/usr/bin/env node
// Post-quantum key-exchange release check. two-web-next has no TLS stack of its own:
// browsers reach the Cloudflare edge and the Worker's fetch() uses Cloudflare's client.
//
//   node ci/pqc-release-check.mjs                 # --tls-clients --worker (release check)
//   node ci/pqc-release-check.mjs --edge [host…]  # browser-side edge handshake
//
// --tls-clients  fails on a tracked Rust crate, Python container or new Python network client:
//                each brings its own TLS stack and needs a ClientHello test offering X25519MLKEM768.
// --worker       runs a throwaway `wrangler dev --remote` Worker (needs CLOUDFLARE_API_TOKEN and
//                CLOUDFLARE_ACCOUNT_ID) and fails when its fetch() offers no hybrid group.
// --edge         needs Node's OpenSSL 3.5+: a hybrid offer must negotiate X25519MLKEM768 and a
//                classic offer must still negotiate X25519.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HYBRID = "X25519MLKEM768";
const isHybrid = (group) => new RegExp(`^${HYBRID}(?: \\(4588\\))?$`).test(String(group));
export const TRACE_URL = "https://pq.cloudflareresearch.com/cdn-cgi/trace";
export const ECHO_URL = "https://tls.peet.ws/api/tls";
const EDGE_HOSTS = ["togetherweown.com", "www.togetherweown.com", "next.togetherweown.com"];

// Pre-existing Python network clients, each with the reason it is not a product TLS path.
export const KNOWN_PY_CLIENTS = new Map([
  ["spike/hyperdrive-semantics/checks.py", "research spike run by hand; not deployed"],
]);
// Fails closed: an import-like line inside a docstring also counts; allowlist it above.
const PY_NET = new Set(
  "ssl socket http.client urllib.request urllib3 requests httpx aiohttp psycopg psycopg2 asyncpg boto3".split(
    " ",
  ),
);
const PY_IMPORT = /^\s*(?:from\s+([\w.]+)\s+import\s+([^#\n]+)|import\s+([^#\n]+))/gm;
const PY_CONTAINER = /^\s*FROM\s+(?:--\S+\s+)*(?:\S+\/)?python(?:[:@\s]|$)/im;

const importNames = (list) =>
  list
    .replace(/[()\\]/g, " ")
    .split(",")
    .map((n) => n.trim().split(/\s+/)[0]);

export function pythonNetImports(text) {
  const hits = [];
  for (const [, from, names, plain] of String(text).matchAll(PY_IMPORT)) {
    const mods = from
      ? [from, ...importNames(names).map((n) => `${from}.${n}`)]
      : importNames(plain);
    hits.push(...mods.filter((m) => PY_NET.has(m) || PY_NET.has(m.split(".")[0])));
  }
  return hits;
}

export function parseTrace(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

export function findTlsClients(files, read) {
  const findings = [];
  for (const file of files) {
    if (file.startsWith("node_modules/") || file.includes("/node_modules/")) continue;
    const base = file.slice(file.lastIndexOf("/") + 1);
    if (base === "Cargo.toml" || base === "Cargo.lock" || file.endsWith(".rs")) {
      findings.push({ file, why: "Rust code can link rustls or OpenSSL" });
    } else if (/^(Dockerfile|Containerfile)(\..*)?$/i.test(base) && PY_CONTAINER.test(read(file))) {
      findings.push({ file, why: "Python container runs its own OpenSSL" });
    } else if (
      file.endsWith(".py") &&
      !KNOWN_PY_CLIENTS.has(file) &&
      pythonNetImports(read(file)).length
    ) {
      findings.push({ file, why: "Python network client uses its own OpenSSL" });
    }
  }
  return findings;
}

// The research trace often says `kex=unknown` for a Worker subrequest, because a fetch
// to another Cloudflare zone stays on Cloudflare's network. The echo shows the ClientHello
// that fetch() sends to an origin outside Cloudflare.
// Only HTTP 200 responses count as evidence, and only the exact X25519MLKEM768 group.
export function classifyWorkerProbe({ trace, echo }) {
  const kex = trace?.status === 200 ? (parseTrace(trace.body ?? "").kex ?? "missing") : "no-trace";
  const groups = [];
  const keyShares = [];
  const extensions = echo?.status === 200 ? echo?.tls?.extensions : [];
  for (const ext of Array.isArray(extensions) ? extensions : []) {
    if (Array.isArray(ext?.supported_groups)) groups.push(...ext.supported_groups.map(String));
    for (const share of Array.isArray(ext?.shared_keys) ? ext.shared_keys : []) {
      if (share && typeof share === "object") keyShares.push(...Object.keys(share));
    }
  }
  const negotiated = isHybrid(kex);
  const offered = groups.some(isHybrid);
  const mode = negotiated
    ? "negotiated"
    : keyShares.some(isHybrid) && offered
      ? "preferred"
      : offered
        ? "supported"
        : "classic-only";
  return {
    ok: negotiated || offered,
    kex,
    mode,
    groups,
    keyShares,
    echoError: echo?.error,
  };
}

function checkTlsClients() {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const findings = findTlsClients(files, (f) => readFileSync(join(ROOT, f), "utf8"));
  for (const f of findings) console.log(`tls-clients: ${f.file}: ${f.why}`);
  console.log(
    `tls-clients: ${findings.length ? "FAIL" : "ok"} (${files.length} tracked files, no own TLS client)`,
  );
  return findings.length === 0;
}

// A fresh connection per call; the HTTP parser rejects truncated bodies. The trace's kex
// must agree with the group the socket negotiated, and the call has a hard 20 s deadline.
function handshake(host, groups) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        host,
        path: "/cdn-cgi/trace",
        agent: false,
        ecdhCurve: groups,
        signal: AbortSignal.timeout(20_000),
      },
      (res) => {
        const group = res.socket.getEphemeralKeyInfo?.()?.name ?? "unknown";
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("error", reject);
        res.on("end", () => {
          if (!res.complete || res.statusCode !== 200)
            return reject(new Error(`HTTP ${res.statusCode} incomplete=${!res.complete}`));
          const kex = parseTrace(body).kex ?? "missing";
          resolve(kex === group ? kex : `mismatch trace=${kex} socket=${group}`);
        });
      },
    );
    req.on("error", reject);
  });
}

async function checkEdge(hosts) {
  let ok = true;
  for (const host of hosts) {
    const hybrid = await handshake(host, `${HYBRID}:X25519`).catch((e) => `error ${e.message}`);
    const classic = await handshake(host, "X25519").catch((e) => `error ${e.message}`);
    const pass = hybrid === HYBRID && classic === "X25519";
    ok &&= pass;
    console.log(
      `edge: ${host}: hybrid offer -> ${hybrid}, classic offer -> ${classic}: ${pass ? "ok" : "FAIL"}`,
    );
  }
  return ok;
}

const probe = (nonce) => `const get = async (url, json) => {
  try { const r = await fetch(url); return { status: r.status, ...(json ? await r.json() : { body: await r.text() }) }; }
  catch (e) { return { error: String(e) }; }
};
export default { async fetch() {
  return Response.json({ nonce: ${JSON.stringify(nonce)}, trace: await get(${JSON.stringify(TRACE_URL)}), echo: await get(${JSON.stringify(ECHO_URL)}, true) });
} };
`;

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WORKER_DEADLINE_MS = 180_000;

async function checkWorker() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    console.log(
      "worker: FAIL (set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for a remote preview)",
    );
    return false;
  }
  const dir = mkdtempSync(join(tmpdir(), "pqc-probe-"));
  const nonce = randomUUID();
  const deadline = Date.now() + WORKER_DEADLINE_MS;
  let child;
  let exited = Promise.resolve();
  // The child runs in its own process group so cleanup also stops wrangler's own children.
  const stop = (signal) => {
    try {
      if (child?.pid) process.kill(-child.pid, signal);
    } catch {}
  };
  const onSignal = (signal) => {
    stop("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal).once("SIGTERM", onSignal);
  try {
    writeFileSync(join(dir, "probe.mjs"), probe(nonce));
    const port = await freePort();
    const args = ["dev", "probe.mjs", "--remote", "--name", "pqc-release-check"];
    args.push("--compatibility-date", "2026-12-01", "--ip", "127.0.0.1", "--port", String(port));
    child = spawn(join(ROOT, "node_modules/.bin/wrangler"), args, {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let spawnError = null;
    exited = new Promise((resolve) => child.once("close", resolve));
    child.once("error", (e) => (spawnError = e));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
    while (Date.now() < deadline && !spawnError && child.exitCode === null) {
      const timeout = Math.max(1, Math.min(30_000, deadline - Date.now()));
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(timeout),
      }).catch(() => null);
      const data = res?.ok ? await res.json().catch(() => null) : null;
      if (data?.nonce === nonce) {
        const r = classifyWorkerProbe(data);
        const echoNote = r.echoError ? ` error=${r.echoError}` : "";
        console.log(`worker: trace ${TRACE_URL} status=${data.trace?.status} kex=${r.kex}`);
        console.log(
          `worker: echo ${ECHO_URL} status=${data.echo?.status} groups=[${r.groups}] key_share=[${r.keyShares}]${echoNote}`,
        );
        console.log(`worker: fetch() PQ mode ${r.mode}: ${r.ok ? "ok" : "FAIL"}`);
        return r.ok;
      }
      if (data) console.log("worker: ignoring a response without this run's nonce");
      await sleep(1000);
    }
    const why = spawnError
      ? `wrangler did not start: ${spawnError.message}`
      : "remote preview never answered";
    console.log(`worker: FAIL (${why})\n${stderr}`);
    return false;
  } finally {
    stop("SIGTERM");
    await Promise.race([exited, sleep(10_000)]);
    stop("SIGKILL");
    process.off("SIGINT", onSignal).off("SIGTERM", onSignal);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const hosts = argv.filter((a) => !a.startsWith("--"));
  if (flags.size === 0) flags.add("--tls-clients").add("--worker");
  const unknown = [...flags].filter((f) => !["--tls-clients", "--worker", "--edge"].includes(f));
  if (unknown.length) throw new Error(`unknown flag ${unknown.join(" ")}`);
  let ok = true;
  if (flags.has("--tls-clients")) ok = checkTlsClients() && ok;
  if (flags.has("--edge")) ok = (await checkEdge(hosts.length ? hosts : EDGE_HOSTS)) && ok;
  if (flags.has("--worker")) ok = (await checkWorker()) && ok;
  console.log(`pqc-release-check: ${ok ? "ok" : "FAIL"}`);
  return ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(2);
    },
  );
}
