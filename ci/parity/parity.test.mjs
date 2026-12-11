// Route-parity tooling selftests: no Worker, no database.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  compareRecordings,
  diffResponse,
  loadRecording,
  parseExceptions,
  report,
} from "./compare.mjs";
import { expandRecording, goldenJson, packRecording } from "./golden.mjs";
import {
  ASSET_ETAG_MASK,
  clientAddress,
  describeBody,
  jsonShape,
  MASK,
  maskAssetEtag,
  normalizeHeaders,
  normalizeSetCookie,
} from "./normalize.mjs";
import { readWranglerConfig } from "../wrangler-config.mjs";
import {
  assertFixtureAdmission,
  compareEdgeAssets,
  compareGeneratedAssetReads,
  comparePreHookAssets,
  expectedApexDocumentResponse,
  GENERATED_ASSET_HEADERS,
  productionTargets,
} from "./production.mjs";
import { signedCookieNames } from "./signed-cookies.mjs";
import { buildVectors, concretePath, listPublicFiles, slug } from "./vectors.mjs";

const repo = join(import.meta.dirname, "../..");
test("production replay refuses missing/on flags, mismatched origin and wrong output shape", () => {
  const config = (path) => readWranglerConfig(readFileSync(join(repo, path), "utf8"));
  const root = config("wrangler.jsonc");
  const kit = config("web/wrangler.production.jsonc");
  const targets = productionTargets(root, kit);
  assert.equal(targets.hono.vars.APP_URL, root.env.production.vars.APP_URL);
  const candidate = targets.kit("installed-entry", "installed-assets");
  assert.equal(candidate.main, "installed-entry");
  assert.equal(candidate.assets.directory, "installed-assets");
  for (const target of [targets.hono, candidate]) {
    for (const key of ["hyperdrive", "routes", "tail_consumers", "triggers"])
      assert.ok(!(key in target), `${key} must not enter local replay`);
  }
  for (const [flag, value] of Object.entries(kit.vars)) {
    if (!flag.startsWith("KIT_ROUTE_")) continue;
    assert.equal(value, "false");
    for (const invalid of [undefined, true, false, "true"]) {
      assert.throws(
        () => productionTargets(root, { ...kit, vars: { ...kit.vars, [flag]: invalid } }),
        new RegExp(`${flag}=false`),
      );
    }
  }
  assert.throws(
    () =>
      productionTargets(root, { ...kit, vars: { ...kit.vars, APP_URL: "https://example.org" } }),
    /production origin/,
  );
  assert.throws(() => productionTargets(root, { ...kit, main: "stock.js" }), /_worker\.js/);
  const overrides = [{ main: "other.ts" }, { assets: { ...root.assets, directory: "other" } }];
  for (const override of overrides) {
    const production = { ...root.env.production, ...override };
    assert.throws(() => productionTargets({ ...root, env: { production } }, kit), /Hono/);
  }
  for (const run_worker_first of [["/*"], undefined, "false"]) {
    const assets = { ...kit.assets, run_worker_first };
    assert.throws(
      () => productionTargets(root, { ...kit, assets }),
      /unreviewed Kit run_worker_first/,
    );
  }
});

test("production replay requires the exact beacon paths on apex HTML", () => {
  const csp = "content-security-policy";
  const baseline = {
    status: 200,
    body: { sha256: "a" },
    headers: {
      "content-type": "text/html; charset=UTF-8",
      [csp]: "connect-src 'self'; script-src 'self'; frame-ancestors 'none'",
      "referrer-policy": "strict-origin",
    },
  };
  const expected = expectedApexDocumentResponse(baseline);
  assert.deepEqual(expected.headers, {
    ...baseline.headers,
    [csp]:
      "connect-src 'self'; script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/; frame-ancestors 'none'",
  });
  // Both a missing source and a broader policy still fail the comparison.
  for (const candidate of [
    baseline,
    { ...expected, headers: { ...expected.headers, [csp]: "script-src *" } },
  ]) {
    assert.deepEqual(
      diffResponse(expected, candidate).map(({ field }) => field),
      [`headers.${csp}`],
    );
  }
  const json = {
    ...baseline,
    headers: { ...baseline.headers, "content-type": "application/json" },
  };
  assert.equal(expectedApexDocumentResponse(json), json);
});

test("edge assets need identical reads without the Worker and 405 refusals with headers", () => {
  const path = "/styles.css";
  const name = "content-security-policy";
  const csp = "img-src 'self' https://cdn.discordapp.com";
  const safe = { [name]: csp, "x-frame-options": "DENY" };
  const body = { sha256: "a" };
  const row = (status, headers, extra = {}) => ({
    response: {
      status,
      headers,
      setCookies: [],
      route: null,
      tailLabel: null,
      body,
      rawSha256: "raw-a",
      ...extra,
    },
  });
  // Hono answers with the asset layer default; the Kit edge adds the five-minute
  // TTL from web/_headers on /styles.css and the other listed paths.
  const honoAsset = { ...safe, "cache-control": "public, max-age=0, must-revalidate" };
  const asset = { ...safe, "cache-control": "public, max-age=300" };
  const missingAsset = {
    ...safe,
    [name]: "script-src 'self'",
    "content-type": "text/html; charset=UTF-8",
    "x-request-id": "<masked>",
  };
  const recording = (vectors) => new Map([[`static/${slug(path)}`, vectors]]);
  const reads = [
    "GET",
    "HEAD",
    "GET accept:html",
    "GET accept:json",
    "GET if-none-match:exact",
    "GET if-none-match:weak",
    "GET if-none-match:star",
  ];
  // Hono's recording of the same file: the Worker ran, so it has a request
  // id, a harness route and a redacted Tail label.
  const worker = { route: "/*", tailLabel: "[redacted]" };
  const baseline = {
    ...Object.fromEntries(
      reads.map((id) => [id, row(200, { ...honoAsset, "x-request-id": "<masked>" }, worker)]),
    ),
    POST: row(404, { ...safe, "x-request-id": "<masked>" }, worker),
    "GET path:trailing-slash": row(404, missingAsset, worker),
  };
  const good = {
    ...Object.fromEntries(reads.map((id) => [id, row(200, asset)])),
    POST: row(405, asset, { body: { kind: "empty" } }),
    "GET path:trailing-slash": row(
      404,
      {
        ...missingAsset,
        [name]:
          "script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/",
      },
      worker,
    ),
  };
  const compare = (vectors) =>
    compareEdgeAssets(
      recording(baseline),
      recording(vectors),
      [path],
      Object.keys(safe),
      csp,
    ).failures.map(({ key, field }) => `${key.split("#")[1]} ${field}`);
  assert.deepEqual(compare(good), []);
  // A read that ran the Worker, or that changed any header or byte, fails.
  assert.deepEqual(compare({ ...good, GET: baseline.GET }), [
    "GET edge",
    "GET headers.cache-control",
  ]);
  const workerRefusal = row(405, asset, { body: { kind: "empty" }, route: "/*" });
  assert.deepEqual(compare({ ...good, POST: workerRefusal }), ["POST edge"]);
  const cache = { ...asset, "cache-control": "public, max-age=31536000, immutable" };
  assert.deepEqual(compare({ ...good, HEAD: row(200, cache) }), ["HEAD headers.cache-control"]);
  // The TTL is exact: the old default, a longer TTL or extra directives all fail.
  for (const value of [
    "public, max-age=0, must-revalidate",
    "public, max-age=3600",
    "public, max-age=300, stale-while-revalidate=60",
    "public, max-age=300, immutable",
  ])
    assert.deepEqual(compare({ ...good, HEAD: row(200, { ...asset, "cache-control": value }) }), [
      "HEAD headers.cache-control",
    ]);
  // Only the listed paths change. /og-1200x630.png keeps the default and a stray
  // five-minute TTL on it fails, as does a refusal without the TTL on /styles.css.
  const og = "/og-1200x630.png";
  const compareOg = (headers) =>
    compareEdgeAssets(
      new Map([[`static/${slug(og)}`, baseline]]),
      new Map([
        [
          `static/${slug(og)}`,
          {
            ...good,
            ...Object.fromEntries(reads.map((id) => [id, row(200, headers)])),
            POST: row(405, safe, { body: { kind: "empty" } }),
          },
        ],
      ]),
      [og],
      Object.keys(safe),
      csp,
    ).failures.map(({ key, field }) => `${key.split("#")[1]} ${field}`);
  assert.deepEqual(compareOg(honoAsset), []);
  assert.deepEqual(
    compareOg(asset),
    reads.map((id) => `${id} headers.cache-control`),
  );
  assert.deepEqual(compare({ ...good, POST: row(405, safe, { body: { kind: "empty" } }) }), [
    "POST headers.cache-control",
  ]);
  const robots = { ...asset, "x-robots-tag": "noindex" };
  assert.deepEqual(compare({ ...good, HEAD: row(200, robots) }), ["HEAD headers.x-robots-tag"]);
  const text = row(200, asset, { body: { sha256: "b" } });
  assert.deepEqual(compare({ ...good, "GET accept:html": text }), ["GET accept:html body"]);
  // Raw bytes can differ while the normalised text hash matches.
  const bytes = row(200, asset, { rawSha256: "raw-b" });
  assert.deepEqual(compare({ ...good, "GET accept:json": bytes }), ["GET accept:json rawSha256"]);
  const tail = row(200, asset, { tailLabel: "[redacted]" });
  assert.deepEqual(compare({ ...good, "GET accept:json": tail }), ["GET accept:json edge"]);
  // Refusals are 405 with the reviewed headers; Worker-first variants keep parity.
  assert.deepEqual(compare({ ...good, POST: row(404, { [name]: csp }) }), [
    "POST status",
    "POST body",
    "POST headers.x-frame-options",
    "POST headers.cache-control",
  ]);
  // A refusal carries only the file's own policy: no cache or robots drift.
  const drift = { ...safe, "cache-control": "public, max-age=31536000, immutable" };
  const refusal = row(405, { ...drift, "x-robots-tag": "noindex" }, { body: { kind: "empty" } });
  assert.deepEqual(compare({ ...good, POST: refusal }), [
    "POST headers.cache-control",
    "POST headers.x-robots-tag",
  ]);
  const slash = row(404, { ...good["GET path:trailing-slash"].response.headers });
  delete slash.response.headers["x-request-id"];
  assert.deepEqual(compare({ ...good, "GET path:trailing-slash": slash }), [
    "GET path:trailing-slash route",
    "GET path:trailing-slash tailLabel",
    "GET path:trailing-slash headers.x-request-id",
  ]);
  const { "GET if-none-match:star": _, ...partial } = good;
  assert.deepEqual(compare(partial), ["GET if-none-match:star missing"]);
});

test("generated /_app reads keep the built bytes and the production header policy", () => {
  const chunk = "/_app/immutable/chunks/a.js";
  const version = "/_app/version.json";
  const read = (headers, rawSha256) => ({ response: { headers, rawSha256 } });
  const vectors = (headers, raw) => ({
    GET: read(headers, raw),
    HEAD: read(headers),
    "GET if-none-match:exact": read(headers),
  });
  const { immutable, mutable } = GENERATED_ASSET_HEADERS;
  const kit = new Map([
    [`static/${slug(chunk)}`, vectors(immutable, "c")],
    [`static/${slug(version)}`, vectors(mutable, "v")],
  ]);
  const digests = { [chunk]: "c", [version]: "v" };
  const fields = (recording, sums = digests) =>
    compareGeneratedAssetReads(recording, [chunk, version], sums).map(
      ({ key, field }) => `${key.split("#")[1]} ${field}`,
    );
  assert.deepEqual(fields(kit), []);
  assert.deepEqual(fields(kit, { ...digests, [chunk]: "other" }), ["GET rawSha256"]);
  const noRobots = { ...immutable, "x-robots-tag": undefined };
  const shortCache = { ...immutable, "cache-control": "public, max-age=0, must-revalidate" };
  const drift = new Map([
    [
      `static/${slug(chunk)}`,
      { GET: read(noRobots, "c"), HEAD: read(shortCache), "GET if-none-match:exact": read({}) },
    ],
    [`static/${slug(version)}`, {}],
  ]);
  assert.deepEqual(fields(drift), [
    "GET headers.x-robots-tag",
    "HEAD headers.cache-control",
    "GET if-none-match:exact headers.cache-control",
    "GET if-none-match:exact headers.x-robots-tag",
    "GET missing",
    "HEAD missing",
    "GET if-none-match:exact missing",
  ]);
});

test("production replay rejects matching but wrongly denied writes", () => {
  const dir = join(repo, "test/fixtures/parity");
  const golden = readdirSync(dir).find((name) => name.startsWith("hono-"));
  const recording = loadRecording(join(dir, golden));
  assertFixtureAdmission(recording, "control");
  recording.get("routes/logout").POST.response.status = 403;
  assert.equal(compareRecordings(recording, structuredClone(recording)).failures.length, 0);
  assert.throws(() => assertFixtureAdmission(recording, "control"), /routes\/logout#POST/);
});

test("pre-hook assets require GET/HEAD, exact 304, no cookies and the reviewed static CSP", () => {
  const path = "/_app/version.json";
  const name = "content-security-policy";
  const csp = "img-src 'self' https://cdn.discordapp.com";
  const safe = { [name]: csp, "x-frame-options": "DENY" };
  const dynamic = { ...safe, [name]: `${csp} https://example.org` };
  const row = (status, headers = safe, setCookies = []) => ({
    response: { status, headers, setCookies },
  });
  const recording = (vectors) => new Map([[`static/${slug(path)}`, vectors]]);
  const exact = "GET if-none-match:exact";
  const miss = row(404, dynamic);
  const hono = recording({ GET: miss, HEAD: miss, [exact]: miss });
  const compare = (vectors) =>
    comparePreHookAssets(hono, recording(vectors), [path], Object.keys(safe), csp);
  const request = { headers: { "if-none-match": '"asset"' } };
  const get = row(200, { ...safe, etag: '"asset"' });
  const good = { GET: get, HEAD: row(200), [exact]: { ...row(304), request } };
  assert.equal(compare(good).failures.length, 0);
  assert.equal(compare({ ...good, GET: row(200) }).failures[0]?.field, "request.if-none-match");
  const bad = {
    GET: row(404, { etag: '"asset"' }),
    [exact]: { ...row(200, dynamic, ["fixture"]), request },
  };
  const fields = ["status", `headers.${name}`, "headers.x-frame-options", "missing"];
  assert.deepEqual(
    compare(bad).failures.map(({ field }) => field),
    [...fields, "status", "setCookies", `headers.${name}`],
  );
  delete dynamic[name];
  assert.deepEqual(
    compare(good).failures.map(({ field }) => field),
    Array(3).fill(`headers.${name}`),
  );
});

const inventory = JSON.parse(
  readFileSync(join(repo, "test/fixtures/route-inventory.json"), "utf8"),
);
const publicFiles = listPublicFiles(join(repo, "public"));
const matrix = buildVectors({
  inventory,
  publicFiles,
  kitPaths: ["/", "/hotzones/voice", "/members/:user"],
  throttles: [{ method: "POST", path: "/logout", limit: 30 }],
});
const ids = (file) => matrix.vectors.filter((v) => v.file === file).map((v) => v.id);

test("every inventory entry, public file and Kit path maps to a recorded vector", () => {
  const keys = new Set(matrix.vectors.map((v) => `${v.file}#${v.id}`));
  for (const entry of inventory) {
    const row = matrix.coverage.find((c) => c.entry === `${entry.method} ${entry.path}`);
    assert.ok(row, `${entry.method} ${entry.path} is covered`);
    assert.ok(keys.has(`${row.file}#${row.vector}`), `${row.file}#${row.vector} exists`);
  }
  for (const path of publicFiles)
    assert.ok(matrix.coverage.some((c) => c.entry === `STATIC GET ${path}`));
  assert.ok(
    matrix.coverage.some(
      (c) => c.entry === "KIT GET /hotzones/voice" && c.file === "kit/hotzones_voice",
    ),
  );
  assert.ok(
    matrix.coverage.some(
      (c) => c.entry === "KIT GET /members/:user" && c.file === "routes/members_user",
    ),
  );
});

test("the matrix carries the method, path, conditional and negotiation vectors", () => {
  const about = ids("routes/about");
  for (const id of [
    "GET",
    "HEAD",
    "OPTIONS",
    "DELETE",
    "GET path:trailing-slash",
    "GET path:__data.json",
    "GET path:encoded-slash",
    "GET path:encoded-percent",
    "GET if-none-match:exact",
    "GET if-none-match:weak",
    "GET if-none-match:star",
    "GET identity:expired",
  ]) {
    assert.ok(about.includes(id), `routes/about has ${id}`);
  }
  assert.ok(ids("routes/e_file..md").includes("GET path:multi-segment"));
  assert.equal(
    matrix.vectors.find((v) => v.file === "routes/e_file..md" && v.id === "GET path:multi-segment")
      .path,
    "/e/a/b.md",
  );
  assert.equal(
    matrix.vectors.find(
      (v) => v.file === "routes/events_file..ics" && v.id === "GET path:multi-segment",
    ).path,
    "/events/a/b.ics",
  );
  const rsvp = [...ids("routes/e_key_rsvp"), ...ids("routes/events_key_rsvp")];
  for (const id of [
    "POST accept:html",
    "POST accept:json",
    "POST origin:cross",
    "POST origin:missing",
    "POST content-type:text",
    "POST body:oversized",
    "PUT identity:member",
  ]) {
    assert.ok(rsvp.includes(id), `rsvp has ${id}`);
  }
  const ops = ids("routes/admin_ops-overrides");
  for (const id of [
    "GET bearer:valid",
    "GET bearer:wrong",
    "POST bearer:valid",
    "POST bearer:wrong",
  ])
    assert.ok(ops.includes(id), `ops-overrides has ${id}`);
  const evidence = ids("routes/admin_queue_source-evidence_id");
  assert.ok(evidence.includes("GET bearer:wrong"));
  assert.ok(!evidence.includes("GET bearer:valid"));
  assert.ok(ids("routes/auth_qa_identity").includes("POST qa-token:wrong"));
  const burst = matrix.vectors.find((v) => v.id === "POST throttle:exhausted");
  assert.equal(burst.repeat, 31);
  assert.equal(burst.file, "routes/logout");
});

test("path helpers are concrete and collision-free", () => {
  assert.equal(concretePath("/events/:key/rsvp"), "/events/01J00000000000000000000001/rsvp");
  assert.equal(concretePath("/admin/*"), "/admin/parity-unregistered");
  assert.equal(slug("/"), "root");
  assert.notEqual(slug("/members/"), slug("/members/*"));
  assert.equal(slug("/.well-known/security.txt"), "_well-known_security.txt");
  assert.throws(() => concretePath("/x/:unknown"), /No parity value/);
  assert.throws(
    () =>
      buildVectors({
        inventory: [
          { method: "GET", path: "/a b", auth: "public" },
          { method: "GET", path: "/a_b", auth: "public" },
        ],
        publicFiles: [],
        kitPaths: [],
        throttles: [],
      }),
    /collision/,
  );
});

test("headers keep the contract and mask per-request values", () => {
  const out = normalizeHeaders([
    "Date",
    "Thu, 01 Jan 2099 00:00:00 GMT",
    "X-Request-Id",
    "abc",
    "Content-Security-Policy",
    "script-src 'self' 'nonce-r4nd0m'",
    "Set-Cookie",
    "__Host-two_session=secret.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
    "Set-Cookie",
    "__Host-two_oauth_state=; Max-Age=0; Path=/",
    "Retry-After",
    "37",
    "Vary",
    "Cookie",
    "x-parity-route",
    "/events/:key",
    "x-parity-alerts",
    "[]",
    "x-parity-outbound",
    '["GET https://discord.com/api"]',
  ]);
  assert.deepEqual(out.headers, {
    "content-security-policy": `script-src 'self' 'nonce-${MASK}'`,
    date: MASK,
    "retry-after": "<seconds>",
    vary: "Cookie",
    "x-request-id": MASK,
  });
  assert.deepEqual(out.setCookies[0], {
    name: "__Host-two_session",
    value: MASK,
    attributes: ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"],
  });
  assert.equal(out.setCookies[1].value, "", "a deletion stays visible");
  assert.equal(out.route, "/events/:key");
  assert.deepEqual(out.outbound, ["GET https://discord.com/api"]);
  assert.deepEqual(normalizeSetCookie("flag").name, "flag");
});

test("dev asset ETags are masked; the app's sha256 ETags are kept", () => {
  const etag = (value) => normalizeHeaders(["ETag", value]).headers.etag;
  assert.equal(etag('"5b20db3024084b7736ae40940ade9026"'), `"${ASSET_ETAG_MASK}"`);
  assert.equal(etag('W/"5b20db3024084b7736ae40940ade9026"'), `W/"${ASSET_ETAG_MASK}"`);
  const app = `"${"a".repeat(64)}"`;
  assert.equal(etag(app), app);
  assert.equal(maskAssetEtag('W/"5b20db3024084b7736ae40940ade9026"'), `W/"${ASSET_ETAG_MASK}"`);
  assert.equal(maskAssetEtag("*"), "*");
});

test("bodies hash after masking nonces and the request id; JSON keeps a shape", () => {
  const a = describeBody(
    Buffer.from('<script nonce="aaa">x</script> id 0011'),
    "text/html; charset=utf-8",
    "0011",
  );
  const b = describeBody(
    Buffer.from('<script nonce="bbb">x</script> id 0022'),
    "text/html",
    "0022",
  );
  assert.equal(a.sha256, b.sha256);
  const json = describeBody(Buffer.from('{"b":[1,2],"a":{"c":null}}'), "application/json", "x");
  assert.deepEqual(json.shape, { a: { c: "null" }, b: ["number"] });
  assert.deepEqual(jsonShape([1, "x"]), [{ oneOf: ["number", "string"] }]);
  assert.equal(describeBody(Buffer.alloc(0), "text/html", "x").kind, "empty");
  assert.equal(describeBody(Buffer.from([0, 1]), "font/woff2", "x").kind, "binary");
  assert.equal(describeBody(Buffer.from("{"), "application/json", "x").kind, "json-invalid");
  assert.match(clientAddress("routes/about#GET"), /^10\.\d+\.\d+\.\d+$/);
});

const response = (overrides = {}) => ({
  status: 200,
  headers: { "content-type": "text/html" },
  setCookies: [],
  body: { kind: "text", bytes: 1, sha256: "a" },
  route: "/about",
  tailLabel: "/about",
  alerts: [],
  outbound: [],
  ...overrides,
});
const recording = (vectors) => new Map([["routes/about", vectors]]);

test("compare reports every field difference and honours approved exceptions", () => {
  assert.deepEqual(diffResponse(response(), response()), []);
  const diffs = diffResponse(
    response(),
    response({ status: 308, headers: { location: "/about" } }),
  );
  assert.deepEqual(
    diffs.map((d) => d.field),
    ["status", "headers.content-type", "headers.location"],
  );
  const base = recording({ GET: { response: response() }, HEAD: { response: response() } });
  const cand = recording({ GET: { response: response({ status: 308 }) } });
  const result = compareRecordings(base, cand, [
    { vector: "routes/about#G*", field: "status", reason: "trailing-slash policy" },
    { vector: "routes/none#GET", field: "*", reason: "stale" },
  ]);
  assert.deepEqual(
    result.failures.map((f) => `${f.key} ${f.field}`),
    ["routes/about#HEAD missing"],
  );
  assert.equal(result.approved.length, 1);
  assert.equal(result.unused.length, 1);
  assert.match(report(result, "selftest"), /1 difference\(s\), 1 approved/);
});

test("the exceptions table in docs/kit-parity-gates.md parses and starts empty", () => {
  const doc = readFileSync(join(repo, "docs/kit-parity-gates.md"), "utf8");
  assert.deepEqual(parseExceptions(doc), []);
  assert.throws(() => parseExceptions("no markers"), /markers/);
  const row =
    "<!-- route-parity-exceptions:start -->\n| `a#GET` | `status` | |\n<!-- route-parity-exceptions:end -->";
  assert.throws(() => parseExceptions(row), /no reason/);
});

test("signed-cookie vectors cover every cookie the card names", () => {
  const signed = signedCookieNames(repo);
  const names = [...signed.keys()];
  for (const name of ["__Host-two_session", "__Host-two_session_status"]) {
    assert.ok(signed.get(name)?.has("src/kit-session.ts"), `${name} is signed by Kit`);
  }
  for (const name of [
    "__Host-two_session",
    "__Host-two_oauth_state",
    "__Host-two_join_source",
    "__Host-two_join_next",
    "__Host-two_session_status",
    "__Host-two_login_next",
  ]) {
    assert.ok(names.includes(name), `${name} is signed in src/`);
  }
  const committed = JSON.parse(
    readFileSync(join(repo, "test/fixtures/parity/signed-cookies.json"), "utf8"),
  );
  assert.deepEqual(
    committed.cookies.map((c) => c.name),
    names,
  );
});

test("goldens are written one vector per line and round-trip", () => {
  const vectors = { GET: { response: { status: 200 } }, HEAD: { response: { status: 200 } } };
  const text = goldenJson({ file: "routes/about" }, { vectors });
  assert.deepEqual(JSON.parse(text), { file: "routes/about", vectors });
  assert.equal(text.trimEnd().split("\n").length, 7);
  const coverage = [{ entry: "GET /", file: "routes/root", vector: "GET" }];
  assert.deepEqual(JSON.parse(goldenJson({ schema: 1 }, { shared: {}, coverage })), {
    schema: 1,
    shared: {},
    coverage,
  });
});

test("the shared table round-trips the committed goldens and rejects bad references", () => {
  const [pinned] = readdirSync(join(repo, "test/fixtures/parity")).filter((name) =>
    name.startsWith("hono-"),
  );
  const dir = join(repo, "test/fixtures/parity", pinned);
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  const expanded = loadRecording(dir);
  assert.equal(
    [...expanded.values()].reduce((sum, vectors) => sum + Object.keys(vectors).length, 0),
    index.vectorCount,
  );
  const repacked = packRecording(expanded);
  assert.deepEqual(repacked.shared, index.shared);
  assert.deepEqual(expandRecording(repacked.files, repacked.shared), expanded);

  const record = { request: { headers: { a: "1" } }, response: { status: 200, headers: {} } };
  const { shared, files } = packRecording(new Map([["routes/about", { GET: record }]]));
  assert.deepEqual(expandRecording(files, shared).get("routes/about").GET, record);
  const [key] = Object.keys(shared);
  const { [key]: _, ...dangling } = shared;
  assert.throws(() => expandRecording(files, dangling), /missing shared key/);
  assert.throws(() => expandRecording(files, { ...shared, ffffffffffffffff: {} }), /unused/);
  const inline = new Map([["routes/about", { GET: record }]]);
  assert.throws(() => expandRecording(inline, shared), /not a shared-table reference/);
});
