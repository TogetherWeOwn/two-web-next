#!/usr/bin/env node
// Post-quantum key-exchange release check. two-web-next has no TLS stack of its own:
// browsers reach the Cloudflare edge and the Worker's fetch() uses Cloudflare's client.
//
//   node ci/pqc-release-check.mjs                 # --tls-clients --worker (release check)
//   node ci/pqc-release-check.mjs --edge [host…]  # browser-side edge handshake
//
// --tls-clients  fails when a tracked Rust crate, Python container or new Python network
//                client appears: those would carry their own TLS stack and need a ClientHello
//                test that offers X25519MLKEM768 first.
// --worker       runs a throwaway `wrangler dev --remote` Worker on Cloudflare (needs
//                CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID). It fetches the research
//                trace and a ClientHello echo, and fails when fetch() offers no hybrid group.
// --edge         connects with Node's OpenSSL (3.5+): a hybrid offer must negotiate
//                X25519MLKEM768 and a classic offer must still negotiate X25519.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PQ = /MLKEM|Kyber/i;
export const TRACE_URL = "https://pq.cloudflareresearch.com/cdn-cgi/trace";
export const ECHO_URL = "https://tls.peet.ws/api/tls";
const EDGE_HOSTS = ["togetherweown.com", "www.togetherweown.com", "next.togetherweown.com"];

// Pre-existing Python network clients, each with the reason it is not a product TLS path.
export const KNOWN_PY_CLIENTS = new Map([
  ["spike/hyperdrive-semantics/checks.py", "research spike run by hand; not deployed"],
]);
const PY_NET =
  /^\s*(?:import|from)\s+(?:ssl|http\.client|urllib\.request|urllib3|requests|httpx|aiohttp|psycopg2?|boto3|asyncpg)\b/m;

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
    } else if (
      /^(Dockerfile|Containerfile)(\..*)?$/.test(base) &&
      /^\s*FROM\s+python:/im.test(read(file))
    ) {
      findings.push({ file, why: "Python container runs its own OpenSSL" });
    } else if (file.endsWith(".py") && !KNOWN_PY_CLIENTS.has(file) && PY_NET.test(read(file))) {
      findings.push({ file, why: "Python network client uses its own OpenSSL" });
    }
  }
  return findings;
}

// The research trace often says `kex=unknown` for a Worker subrequest, because a fetch
// to another Cloudflare zone stays on Cloudflare's network. The echo shows the ClientHello
// that fetch() sends to an origin outside Cloudflare.
export function classifyWorkerProbe({ trace, echo }) {
  const kex = parseTrace(trace?.body ?? "").kex ?? "missing";
  const groups = [];
  const keyShares = [];
  for (const ext of echo?.tls?.extensions ?? []) {
    if (Array.isArray(ext.supported_groups)) groups.push(...ext.supported_groups);
    for (const share of ext.shared_keys ?? []) keyShares.push(...Object.keys(share));
  }
  const offered = groups.some((g) => PQ.test(g));
  const ok = PQ.test(kex) || offered;
  const mode = keyShares.some((g) => PQ.test(g))
    ? "preferred"
    : offered
      ? "supported"
      : "classic-only";
  return {
    ok,
    kex,
    mode: PQ.test(kex) ? "negotiated" : mode,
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

function handshake(host, groups) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host, port: 443, servername: host, ecdhCurve: groups, ALPNProtocols: ["http/1.1"] },
      () =>
        socket.write(`GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
    );
    let body = "";
    socket.setTimeout(15_000, () => socket.destroy(new Error("timeout")));
    socket.on("data", (d) => (body += d));
    socket.on("end", () =>
      resolve(parseTrace(body.slice(body.indexOf("\r\n\r\n") + 4)).kex ?? "missing"),
    );
    socket.on("error", reject);
  });
}

async function checkEdge(hosts) {
  let ok = true;
  for (const host of hosts) {
    const hybrid = await handshake(host, "X25519MLKEM768:X25519").catch(
      (e) => `error ${e.message}`,
    );
    const classic = await handshake(host, "X25519").catch((e) => `error ${e.message}`);
    const pass = hybrid === "X25519MLKEM768" && classic === "X25519";
    ok &&= pass;
    console.log(
      `edge: ${host}: hybrid offer -> ${hybrid}, classic offer -> ${classic}: ${pass ? "ok" : "FAIL"}`,
    );
  }
  return ok;
}

const PROBE = `const get = async (url, json) => {
  try { const r = await fetch(url); return { status: r.status, ...(json ? await r.json() : { body: await r.text() }) }; }
  catch (e) { return { error: String(e) }; }
};
export default { async fetch() {
  return Response.json({ trace: await get(${JSON.stringify(TRACE_URL)}), echo: await get(${JSON.stringify(ECHO_URL)}, true) });
} };
`;

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function checkWorker() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    console.log(
      "worker: FAIL (set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for a remote preview)",
    );
    return false;
  }
  const dir = mkdtempSync(join(tmpdir(), "pqc-probe-"));
  const port = await freePort();
  writeFileSync(join(dir, "probe.mjs"), PROBE);
  const args = [
    "dev",
    "probe.mjs",
    "--remote",
    "--name",
    "pqc-release-check",
    "--compatibility-date",
    "2026-12-01",
  ];
  const child = spawn(
    join(ROOT, "node_modules/.bin/wrangler"),
    [...args, "--ip", "127.0.0.1", "--port", String(port)],
    {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
  try {
    for (let i = 0; i < 90 && child.exitCode === null; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (res?.ok) {
        const r = classifyWorkerProbe(await res.json());
        console.log(`worker: trace ${TRACE_URL} kex=${r.kex}`);
        console.log(
          `worker: echo ${ECHO_URL} groups=[${r.groups}] key_share=[${r.keyShares}]${r.echoError ? ` error=${r.echoError}` : ""}`,
        );
        console.log(`worker: fetch() PQ mode ${r.mode}: ${r.ok ? "ok" : "FAIL"}`);
        return r.ok;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    console.log(`worker: FAIL (remote preview never answered)\n${stderr}`);
    return false;
  } finally {
    child.kill();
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
