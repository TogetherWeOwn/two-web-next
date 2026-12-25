import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = resolve(root, "src");
const throttlingDoc = readFileSync(resolve(root, "docs/throttling.md"), "utf8");
const bodyLimitsDoc = readFileSync(resolve(root, "docs/body-limits.md"), "utf8");

function srcFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
    }
  };
  walk(srcDir);
  return out;
}

function stripComments(text: string, filename = ""): string {
  const tsx = filename.endsWith("x");
  const parseIn = (tsxMode: boolean) =>
    parse(text, {
      sourceType: "module",
      plugins: tsxMode ? ["typescript", "jsx"] : ["typescript"],
    });
  let parsed;
  try {
    parsed = parseIn(tsx);
  } catch (error) {
    if (filename !== "" || tsx) throw error;
    parsed = parseIn(true);
  }
  const { comments } = parsed;
  let out = "";
  let cursor = 0;
  for (const { start, end } of comments ?? []) {
    if (start === undefined || end === undefined) throw new Error("Comment source range missing");
    out += text.slice(cursor, start);
    out += text.slice(start, end).replace(/[^\r\n]/g, " ");
    cursor = end;
  }
  return out + text.slice(cursor);
}

const literalGuard =
  /\b(?:throttleGuard\(\s*c|checkRequestThrottle\(\s*request\s*,\s*env)\s*,\s*"([^"]+)"\s*,/;

function guardBuckets(): Map<string, string[]> {
  const byBucket = new Map<string, Set<string>>();
  for (const full of srcFiles()) {
    const rel = full.slice(root.length + 1);
    const text = stripComments(readFileSync(full, "utf8"), full);
    for (const match of text.matchAll(new RegExp(literalGuard.source, "g"))) {
      const bucket = match[1]!;
      if (!byBucket.has(bucket)) byBucket.set(bucket, new Set());
      byBucket.get(bucket)!.add(rel);
    }
  }
  const out = new Map<string, string[]>();
  for (const [bucket, files] of byBucket) out.set(bucket, [...files].sort());
  return out;
}

function nonLiteralThrottleSites(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const full of srcFiles()) {
    const rel = full.slice(root.length + 1);
    if (rel === "src/throttle.ts") continue;
    const text = stripComments(readFileSync(full, "utf8"), full);
    for (const call of text.matchAll(/\bthrottle\(/g)) {
      if (!/^throttle\(\s*"[^"]+"\s*,/.test(text.slice(call.index))) {
        counts.set(rel, (counts.get(rel) ?? 0) + 1);
      }
    }
  }
  return counts;
}

function nonLiteralGuardSites(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const full of srcFiles()) {
    const rel = full.slice(root.length + 1);
    if (rel === "src/throttle.ts") continue;
    const text = stripComments(readFileSync(full, "utf8"), full);
    for (const call of text.matchAll(/\b(?:throttleGuard|checkRequestThrottle)\(/g)) {
      if (text.slice(call.index).search(literalGuard) !== 0) {
        counts.set(rel, (counts.get(rel) ?? 0) + 1);
      }
    }
  }
  return counts;
}

describe("inventory comment stripping", () => {
  it.each([
    'const path = "/probe/*";',
    "const path = '/probe/*';",
    "const path = `/probe/*`;",
    'const path = `/probe/${"/*"}/${throttleGuard(ctx, "nested-guard", 1)}`;',
    'const path = "escaped \\" /* https://example.test/*";',
    "const path = /[/*]+/;",
    'const path = <div title="/probe/*">{/* jsx-only */}</div>;',
  ])("preserves literals and registrations after %s", (prefix) => {
    const registrations = [
      'throttle("hidden-bucket", 1);',
      'throttleGuard(c, "hidden-guard", 1);',
      "throttle(BUCKET, 1);",
      'throttleGuard(ctx, "renamed-context", 1);',
    ].join("\n");
    const stripped = stripComments(`${prefix}\n${registrations}\n/* trailing-only */`);
    expect(stripped).toContain(registrations);
    expect(stripped).toContain(prefix.replace("{/* jsx-only */}", "{              }"));
    expect(stripped).not.toContain("trailing-only");
  });

  it("removes real comments without merging tokens or consuming later code", () => {
    const stripped = stripComments(
      [
        '/* throttle("block-only", 1); */',
        'const path = "/probe/*";// throttle("line-only", 1);',
        'const url = "https://example.test/*";',
        'throttle(/* argument-only */ "visible", 1);',
        'const path2 = `/probe/${/* interpolation-only */ "*"}`;',
        "const first = 1;/* separator-only */const second = 2;",
        'throttleGuard(c, "visible-guard", 1);',
      ].join("\n"),
    );
    for (const comment of [
      "block-only",
      "line-only",
      "argument-only",
      "interpolation-only",
      "separator-only",
    ]) {
      expect(stripped).not.toContain(comment);
    }
    expect(stripped).toContain('const path = "/probe/*";');
    expect(stripped).toContain('const url = "https://example.test/*";');
    expect(stripped).toMatch(/throttle\(\s+"visible", 1\);/);
    expect(stripped).toMatch(/1;\s+const second/);
    expect(stripped).toContain('throttleGuard(c, "visible-guard", 1);');
  });
});

describe("throttle bucket inventory", () => {
  it("pins in-handler guard buckets to their call sites", () => {
    const found = guardBuckets();
    expect([...found.keys()].sort()).toEqual([
      "admin-write",
      "alert-probe",
      "event-write",
      "login-callback",
      "login-recover",
      "login-redirect",
      "logout",
      "qa-login",
      "staging-voice-move",
    ]);
    expect(found.get("admin-write")).toEqual([
      "src/admin/event-form.tsx",
      "src/admin/featured-actions.ts",
      "src/admin/kit-affiliate-programs.ts",
      "src/admin/kit-game-reviews.ts",
      "src/admin/kit-queue-redispatch.ts",
      "src/admin/kit-reconciliation-write.ts",
    ]);
    expect(found.get("alert-probe")).toEqual(["src/alert-probe.ts"]);
    expect(found.get("login-redirect")).toEqual(["src/auth/discord-login.ts"]);
    expect(found.get("login-callback")).toEqual(["src/auth/routes.ts"]);
    expect(found.get("login-recover")).toEqual(["src/write-recovery.tsx"]);
    expect(found.get("event-write")).toEqual(["src/events/kit-event-write-fetch.ts"]);
    expect(found.get("logout")).toEqual(["src/kit-sign-out.ts"]);
    expect(found.get("qa-login")).toEqual(["src/auth/qa-login.ts"]);
    expect(found.get("staging-voice-move")).toEqual(["src/probes/staging-voice-move.ts"]);
  });

  it("fails loudly on non-literal throttle registrations", () => {
    expect(Object.fromEntries(nonLiteralThrottleSites())).toEqual({
      "src/profiles/kit-write.ts": 1,
      "src/profiles/patch-core.ts": 1,
    });
    expect(Object.fromEntries(nonLiteralGuardSites())).toEqual({
      "src/events/routes-shared.ts": 1,
    });
    const publicReads = stripComments(
      readFileSync(resolve(root, "src/events/routes-shared.ts"), "utf8"),
    );
    expect(publicReads).toContain('PUBLIC_READ_BUCKET = "events-read"');
    expect(publicReads).toContain("checkRequestThrottle(request, env, PUBLIC_READ_BUCKET,");
  });

  it("pins join, profile-write and rsvp-write buckets to their call sites", () => {
    const service = stripComments(readFileSync(resolve(root, "src/join/service.ts"), "utf8"));
    expect(service).toContain('JOIN_THROTTLE_BUCKET = "join"');
    const routeShared = stripComments(
      readFileSync(resolve(root, "src/join/route-shared.ts"), "utf8"),
    );
    expect(routeShared).toContain("${JOIN_THROTTLE_BUCKET}:");
    const profilePatch = stripComments(
      readFileSync(resolve(root, "src/profiles/patch-core.ts"), "utf8"),
    );
    expect(profilePatch).toContain("deps.throttle(`profile-write:${viewer.id}`)");
    const kitWrite = stripComments(
      readFileSync(resolve(root, "src/profiles/kit-write.ts"), "utf8"),
    );
    expect(kitWrite).toContain("profileWriteThrottleFor(env, bucket)");
    const rsvp = stripComments(readFileSync(resolve(root, "src/events/rsvp.ts"), "utf8"));
    expect(rsvp.match(/rsvp-write:/g)?.length).toBe(3);
  });

  it("documents every bucket in docs/throttling.md with live file pointers", () => {
    for (const bucket of [...guardBuckets().keys(), "join", "profile-write", "rsvp-write"]) {
      expect(throttlingDoc, `docs mention discovered bucket ${bucket}`).toContain(bucket);
    }
    for (const bucket of [
      "login-redirect",
      "login-callback",
      "login-recover",
      "qa-login",
      "alert-probe",
      "join",
      "logout",
      "event-write",
      "admin-write",
      "profile-write",
      "events-read",
      "rsvp-write",
    ]) {
      expect(throttlingDoc, `docs mention ${bucket}`).toContain(bucket);
    }
    for (const file of [
      "src/auth/routes.ts",
      "src/write-recovery.tsx",
      "src/alert-probe.ts",
      "src/join/service.ts",
      "src/join/route-shared.ts",
      "src/events/kit-event-write-fetch.ts",
      "src/admin/event-form.tsx",
      "src/profiles/routes-admission.ts",
      "src/events/routes-shared.ts",
      "src/public-data/routes.ts",
      "src/mcp/routes.ts",
      "src/events/rsvp.ts",
      "src/islands/contracts-rsvp-button.ts",
    ]) {
      expect(throttlingDoc, `docs point at ${file}`).toContain(file);
    }
    expect(throttlingDoc).not.toContain("src/index.tsx");
    expect(throttlingDoc).not.toContain("src/events/routes.tsx");
    expect(throttlingDoc).not.toContain("src/islands/contracts.ts");
    expect(throttlingDoc).toContain("POST /admin/featured");
    expect(throttlingDoc).toContain("POST /admin/events");
    expect(throttlingDoc).toContain("POST /admin/queue/failed/:id/redispatch");
    expect(throttlingDoc).toContain("PATCH /admin/affiliate-programs/:store");
    expect(throttlingDoc).toContain("POST /admin/game-reviews/:id");
    expect(throttlingDoc).toContain("POST /admin/reconciliation/:key");
  });

  it("pins each bucket to its registration file in its own table row", () => {
    const bucketFiles = new Map<string, string[]>([
      ["join", ["src/join/service.ts", "src/join/route-shared.ts"]],
      [
        "profile-write",
        [
          "src/profiles/routes-admission.ts",
          "src/profiles/kit-write.ts",
          "src/profiles/patch-core.ts",
        ],
      ],
      ["rsvp-write", ["src/events/rsvp.ts"]],
    ]);
    for (const [bucket, files] of guardBuckets()) {
      bucketFiles.set(bucket, [...(bucketFiles.get(bucket) ?? []), ...files]);
    }
    const rows = throttlingDoc.split("\n").filter((line) => line.startsWith("|"));
    for (const [bucket, files] of bucketFiles) {
      const hits = rows.filter((row) => row.includes(`\`${bucket}`));
      expect(hits.length, `docs table rows mentioning \`${bucket}`).toBeGreaterThan(0);
      for (const row of hits) {
        for (const file of files) {
          expect(row, `\`${bucket}\` row points at ${file}`).toContain(file);
        }
      }
    }
  });

  it("documents the installed MCP limiter and handler", () => {
    expect(bodyLimitsDoc).toContain("POST /mcp");
    expect(bodyLimitsDoc).toContain("web/src/lib/server/mcp.ts");
    expect(bodyLimitsDoc).toContain("src/mcp/routes.ts");
  });

  it("every src/ pointer in both docs resolves to an existing file", () => {
    for (const [name, doc] of [
      ["docs/throttling.md", throttlingDoc],
      ["docs/body-limits.md", bodyLimitsDoc],
    ] as const) {
      const pointers = new Set<string>();
      for (const match of doc.matchAll(/(?:web\/)?src\/[A-Za-z0-9._/-]+\.(?:tsx?|md)/g)) {
        pointers.add(match[0]);
      }
      expect(pointers.size, `${name} has src pointers`).toBeGreaterThan(0);
      for (const pointer of pointers) {
        expect(existsSync(resolve(root, pointer)), `${name} pointer ${pointer}`).toBe(true);
      }
    }
  });
});
