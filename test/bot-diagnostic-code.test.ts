import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { diagnosticCode } from "../src/bot/diagnostic-code";

const source = readFileSync(new URL("../src/bot/diagnostic-code.ts", import.meta.url), "utf8");

function productionVocabulary(): string[] {
  const block = source.match(
    /const DIAGNOSTIC_CODES\b[^=]*=\s*new Set(?:<[^>]*>)?\(\[([^\]]*)\]\)/,
  )?.[1];
  expect(block, "DIAGNOSTIC_CODES Set literal in src/bot/diagnostic-code.ts").toBeDefined();
  const rest = block!.replace(/"[^"\\\n]*"\s*,?/g, "").trim();
  expect(rest, "DIAGNOSTIC_CODES holds only plain string literals").toBe("");
  return [...block!.matchAll(/"([^"\\\n]*)"/g)].map((m) => m[1]!);
}

const MEMBERS = [
  "malformed",
  "unauthorized",
  "stale_request",
  "action_not_allowed",
  "replayed",
  "in_progress",
  "discord_rejected",
  "rate_limited",
  "internal",
  "discord_unavailable",
  "upstream_timeout",
  "needs_reconciliation",
];

const CANARY = "CANARY-DIAGNOSTIC-CODE-7q2m8z4t";

const NEAR_MISSES = [
  "Malformed",
  "MALFORMED",
  "Rate_Limited",
  "RATE_LIMITED",
  "Internal",
  "UNKNOWN",
  "unknown",
  " malformed",
  "malformed ",
  "malformed\n",
  "\tmalformed",
  "rate_limited ",
  " internal",
  "malforme",
  "alformed",
  "malformedx",
  "xmalformed",
  "unauthorizedd",
  "unauthorize",
  "internals",
  "replay",
  "stale-request",
  "stale request",
  "staleRequest",
  "action-not-allowed",
  "action not allowed",
  "in-progress",
  "inprogress",
  "discord-rejected",
  "discord.rejected",
  "discordrejected",
  "rate-limited",
  "rate limited",
  "rateLimited",
  "upstream-timeout",
  "upstreamTimeout",
  "discord-unavailable",
  "discordunavailable",
  "needs-reconciliation",
  "needs reconciliation",
  "needsReconciliation",
  "needs_reconciliatio",
  "xneeds_reconciliation",
  "unauthorised",
  "re-played",
];

const SECRET_BEARING = [
  CANARY,
  `malformed:${CANARY}`,
  `${CANARY}:rate_limited`,
  `Bearer ${CANARY}`,
  `{"code":"internal","token":"${CANARY}"}`,
  `token=${CANARY}&code=internal`,
  `discord_token_${CANARY}`,
  `webhook https://discord.example/api/webhooks/${CANARY}`,
  `pem-private-key-block(${CANARY})`,
  `SELECT * FROM sessions WHERE token='${CANARY}'; DROP TABLE sessions;--`,
  CANARY.repeat(10),
  "x".repeat(1000),
];

const HOSTILE_STRINGS = [
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "0",
  "123",
  "true",
  "false",
  "null",
  "undefined",
  "NaN",
  "Infinity",
  // Unicode and control smuggling.
  "malformed\u200b",
  "ｍalformed",
  "internal\u0000",
  "rate_limited🔥",
  "internal\nDROP TABLE jobs;--",
  "bad code!\nDROP",
  "a b/c:d",
  "foo.bar-baz_1",
];

const UNKNOWN_STRINGS = [...NEAR_MISSES, ...SECRET_BEARING, ...HOSTILE_STRINGS];

const NON_STRINGS: unknown[] = [
  undefined,
  null,
  0,
  1,
  -1,
  Number.NaN,
  true,
  false,
  {},
  [],
  ["malformed"],
  { code: "internal" },
  Symbol("internal"),
  Symbol.for("rate_limited"),
  10n,
  () => "internal",
];

describe("diagnosticCode round-trips the closed 12-member vocabulary", () => {
  it("pins MEMBERS to the production vocabulary of exactly 12 distinct codes", () => {
    const production = productionVocabulary();
    expect(production).toHaveLength(12);
    expect(new Set(production).size).toBe(12);
    expect([...production].sort()).toEqual([...MEMBERS].sort());
  });

  it.each(MEMBERS)("round-trips %s", (code) => {
    expect(diagnosticCode(code)).toBe(code);
  });

  it("collapses every other string literal in the module to unknown", () => {
    const others = [...source.matchAll(/"([^"\\\n]*)"/g)]
      .map((m) => m[1]!)
      .filter((literal) => !MEMBERS.includes(literal));
    expect(others.length, "module literals outside MEMBERS").toBeGreaterThan(0);
    for (const literal of others) {
      expect(diagnosticCode(literal)).toBe("unknown");
    }
  });
});

describe("diagnosticCode collapses unknown inputs to exactly unknown", () => {
  it("maps the empty string to unknown", () => {
    expect(diagnosticCode("")).toBe("unknown");
  });

  it.each(NON_STRINGS)("maps non-string %p to unknown", (code) => {
    expect(diagnosticCode(code)).toBe("unknown");
  });

  it.each(NEAR_MISSES)("maps near-miss %p to unknown", (code) => {
    expect(diagnosticCode(code)).toBe("unknown");
  });

  it.each(SECRET_BEARING)("maps secret-bearing input to unknown without the canary", (code) => {
    const out = diagnosticCode(code);
    expect(out).toBe("unknown");
    expect(out).not.toContain(CANARY);
  });

  it.each(HOSTILE_STRINGS)("maps hostile string %p to unknown", (code) => {
    expect(diagnosticCode(code)).toBe("unknown");
  });

  it("collapses every distinct unknown input to one identical fixed string", () => {
    const outputs = new Set(UNKNOWN_STRINGS.map((code) => diagnosticCode(code)));
    expect(outputs).toEqual(new Set(["unknown"]));
  });

  it("is stable: classifying twice changes nothing", () => {
    for (const code of [...MEMBERS, "", ...UNKNOWN_STRINGS, ...NON_STRINGS]) {
      expect(diagnosticCode(diagnosticCode(code))).toBe(diagnosticCode(code));
    }
  });

  it("keeps the unknown corpus genuinely outside the vocabulary", () => {
    expect(UNKNOWN_STRINGS.length).toBeGreaterThan(0);
    for (const code of UNKNOWN_STRINGS) {
      expect(MEMBERS).not.toContain(code);
    }
  });
});
