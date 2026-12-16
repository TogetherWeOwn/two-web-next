import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { Identifier } from "@babel/types";
import { describe, expect, it } from "vitest";
import {
  JOURNEY_TTL_SECONDS as JOIN_JOURNEY_TTL_SECONDS,
  STATE_TTL_SECONDS as JOIN_STATE_TTL_SECONDS,
} from "../src/join/route";
import { THROTTLE_COUNTER_RETENTION_MINUTES } from "../src/join/service";
import { MEMBER_ACCESS_LOG_RETENTION_DAYS } from "../src/jobs/constants";
import { OAUTH_JOURNEY_TTL_SECONDS } from "../src/oauth-journeys";
import { MEMBER_STATS_BUDGET_MS } from "../src/profiles/stats";
import { POLICY_FILE, POLICY_VERSION } from "../src/privacy";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import { SESSION_ABSOLUTE_MAX_AGE_SECONDS, SESSION_TTL_SECONDS } from "../src/sessions";
import { GUEST_GAMES_TTL_SECONDS } from "../src/games/guest-games-route";
import { STATE_TTL_SECONDS as OAUTH_STATE_TTL_SECONDS } from "../src/auth/state";
import { JOURNEY_TTL_SECONDS as RETURN_JOURNEY_TTL_SECONDS } from "../src/return-journey";
import { WRITE_RECOVERY_TTL_SECONDS } from "../src/write-recovery";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string): string => readFileSync(resolve(root, file), "utf8");

const WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];
const spell = (n: number): string => WORDS[n] ?? String(n);
const SPOKEN_MS: Record<number, string> = { 500: "half a second" };

type Paragraph = { section: string; text: string };

function policyParagraphs(markdown: string): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let section = "";
  for (const block of markdown.split(/\n\s*\n|\n(?=- )/)) {
    const text = block.replace(/\s+/g, " ").trim();
    if (text.startsWith("## ")) section = text.slice(3);
    else if (text) paragraphs.push({ section, text });
  }
  return paragraphs;
}

const POLICY = policyParagraphs(POLICY_MARKDOWN);

function paragraphNaming(anchor: string): Paragraph {
  const hits = POLICY.filter((p) => p.text.includes(anchor));
  expect(hits, `${POLICY_FILE} needs exactly one paragraph naming "${anchor}"`).toHaveLength(1);
  return hits[0]!;
}

const mentions = (text: string, phrase: string): boolean =>
  new RegExp(`(?<![\\w-])${phrase}(?![\\w-])`).test(text);

const UNIT =
  /(?<![\w-])(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|ms)(?![\w-])/i;
const DURATION =
  /(?<![\w-])(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|ninety|half a|a)[ -](?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|ms)(?![\w-])/gi;

const durationsOf = (text: string): string[] => text.toLowerCase().match(DURATION) ?? [];

function unaccountedSentences(paragraphText: string, pinnedPhrases: string[]): string[] {
  const pinned = new Set(pinnedPhrases.flatMap(durationsOf));
  return paragraphText
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => UNIT.test(sentence))
    .filter((sentence) => {
      const durations = durationsOf(sentence);
      return durations.length === 0 || durations.some((duration) => !pinned.has(duration));
    });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

type Claim = { label: string; anchor: string; phrase: string; pin: string };

const CLAIMS: Claim[] = [
  {
    label: "Rate-limit counters",
    anchor: "Rate-limit counters",
    phrase: `${spell(THROTTLE_COUNTER_RETENTION_MINUTES)} minutes`,
    pin: "THROTTLE_COUNTER_RETENTION_MINUTES, src/http/throttle.ts",
  },
  {
    label: "Activity stats budget",
    anchor: "Activity stats are not stored here",
    phrase: SPOKEN_MS[MEMBER_STATS_BUDGET_MS] ?? `${MEMBER_STATS_BUDGET_MS} milliseconds`,
    pin: "MEMBER_STATS_BUDGET_MS, src/profiles/stats.ts",
  },
  {
    label: "Sign-in session cookie",
    anchor: "`__Host-two_session` keeps you signed in",
    phrase: `${SESSION_TTL_SECONDS / 60} minutes`,
    pin: "SESSION_TTL_SECONDS, src/sessions.ts",
  },
  {
    label: "Sign-in session cookie",
    anchor: "`__Host-two_session` keeps you signed in",
    phrase: `${spell(SESSION_TTL_SECONDS / 3600)} hours`,
    pin: "SESSION_TTL_SECONDS, src/sessions.ts",
  },
  {
    label: "Absolute session age cap",
    anchor: "`__Host-two_session` keeps you signed in",
    phrase: `${SESSION_ABSOLUTE_MAX_AGE_SECONDS / 3600} hours`,
    pin: "SESSION_ABSOLUTE_MAX_AGE_SECONDS, src/sessions.ts",
  },
  {
    label: "Absolute cap changelog",
    anchor: "Version 6 caps every sign-in",
    phrase: `${SESSION_ABSOLUTE_MAX_AGE_SECONDS / 3600} hours`,
    pin: "SESSION_ABSOLUTE_MAX_AGE_SECONDS, src/sessions.ts",
  },
  {
    label: "Guest games cookie",
    anchor: "`__Host-two_guest_games_` cookies remember",
    phrase: `${GUEST_GAMES_TTL_SECONDS / 86400} days from when you saved that edition`,
    pin: "GUEST_GAMES_TTL_SECONDS, src/games/guest-games-route.ts",
  },
  {
    label: "Guest games cookie changelog",
    anchor: "Version 16 adds first-party `__Host-two_guest_games_` cookies",
    phrase: `${GUEST_GAMES_TTL_SECONDS / 86400} days from the day you save that edition`,
    pin: "GUEST_GAMES_TTL_SECONDS, src/games/guest-games-route.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${OAUTH_STATE_TTL_SECONDS / 60} minutes`,
    pin: "STATE_TTL_SECONDS, src/auth/state.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${OAUTH_JOURNEY_TTL_SECONDS / 60} minutes`,
    pin: "OAUTH_JOURNEY_TTL_SECONDS, src/oauth-journeys.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${JOIN_STATE_TTL_SECONDS / 60} minutes`,
    pin: "STATE_TTL_SECONDS, src/join/route.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${JOIN_JOURNEY_TTL_SECONDS / 60} minutes`,
    pin: "JOURNEY_TTL_SECONDS, src/join/route.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${RETURN_JOURNEY_TTL_SECONDS / 60} minutes`,
    pin: "JOURNEY_TTL_SECONDS, src/return-journey.ts",
  },
  {
    label: "Journey cookies",
    anchor: "`__Host-two_oauth_state`",
    phrase: `at most ${WRITE_RECOVERY_TTL_SECONDS / 60} minutes`,
    pin: "WRITE_RECOVERY_TTL_SECONDS, src/write-recovery.tsx",
  },
];

const V12_RETENTION = [
  ["Community submissions, support tickets", "2 years"],
  ["Private support-ticket transcripts live in Discord, not", "2 years"],
  ["- **Discord server, voice, Join-to-Create", "13 months"],
  ["- **Discord server, voice, Join-to-Create", "2 years"],
  ["- **Discord server, voice, Join-to-Create", "25 months"],
  ["Join attempts", "13 months"],
  ["Event searches", "25 months"],
  ["Leaderboard views", "25 months"],
  ["Leaderboard views", "2 years"],
  ["That access log", "2 years"],
  ["The access log (who looked", "2 years"],
  ["we keep anti-raid join-risk signals", "3 years after the event or change"],
  ["we keep anti-raid join-risk signals", "2 years"],
  ["The access log (who looked", "3 years after that change"],
  ["Version 12 extends Cloudflare's cookieless measurement script", "13 months"],
  ["Version 12 extends Cloudflare's cookieless measurement script", "2 years"],
  ["Version 12 extends Cloudflare's cookieless measurement script", "25 months"],
  ["Version 12 extends Cloudflare's cookieless measurement script", "3-year"],
  ["Price alerts (optional)", "12 months"],
  ["Price alerts (optional)", "12-month"],
  ["Your last sign-in date", "12-month"],
  ["Alert email address (optional)", "7 days"],
  ["Alert email address (optional)", "12-month"],
  ["Alert email address (optional)", "12 months"],
  ["Account game lists (optional)", "7 days"],
  ["Account game lists (optional)", "12 months"],
  ["Version 16 also describes account game lists", "12 months"],
  ["Version 16 also describes account game lists", "12-month"],
] as const;

const OUT_OF_SCOPE = [
  {
    anchor: "Your event RSVPs",
    claim: "15 minutes",
    reason: "bot-owned, Discord reminder scheduler in two-bot-next",
  },
  {
    anchor: "Optional Steam and external account linking",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "Cookieless go.two.gg click counters",
    claim: "3 months",
    reason: "external Cloudflare Workers Analytics Engine retention",
  },
  {
    anchor: "Cookieless go.two.gg click counters",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "The search words can also appear in the page address",
    claim: "7 days",
    reason: "external Cloudflare Web Analytics and Workers Logs retention",
  },
  {
    anchor: "Cloudflare keeps unsampled Web Analytics data",
    claim: "7 days",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "Cloudflare keeps unsampled Web Analytics data",
    claim: "6 months",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "To find and fix problems, our services keep request, error and trace logs",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "Similarly, Steam sync diagnostic logs",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "You also have direct self-service opt-out",
    claim: "72 hours",
    reason: "bot-owned, DELETION_SLA_HOURS in two-bot-cutover::retention",
  },
  {
    anchor: "The server's recent plays",
    claim: "90 days",
    reason: "bot-owned, recent music plays retention in two-bot-next",
  },
  {
    anchor: "Depending on where you live",
    claim: "one month",
    reason: "statutory deadline for EU and UK privacy requests",
  },
  {
    anchor: "Depending on where you live",
    claim: "45 days",
    reason: "statutory deadline for US state privacy requests",
  },
  {
    anchor: "Version 8 names togetherweown.com",
    claim: "7 days",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "Version 8 names togetherweown.com",
    claim: "6 months",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "Version 8 names togetherweown.com",
    claim: "15-minute",
    reason: "bot-owned, Discord reminder scheduler in two-bot-next",
  },
  {
    anchor: "Version 9 discloses TWO Bot",
    claim: "90 days",
    reason: "bot-owned, retention pruning in two-bot-cutover::retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "30 days",
    reason: "bot-owned, retention pruning in two-bot-cutover::retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "45 days",
    reason: "bot-owned, retention pruning in two-bot-cutover::retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "90 days",
    reason: "bot-owned, retention pruning in two-bot-cutover::retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "3 months",
    reason: "external Cloudflare Workers Analytics Engine retention",
  },
  {
    anchor: "Version 10 replaces hyper-specific legacy restrictions",
    claim: "72 hours",
    reason: "bot-owned, DELETION_SLA_HOURS in two-bot-cutover::retention",
  },
  {
    anchor: "Version 12 extends Cloudflare's cookieless measurement script",
    claim: "7 days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "Version 15 adds TWO Bot's music feature",
    claim: "90 days",
    reason: "bot-owned, recent music plays retention in two-bot-next",
  },
];

const PINNED_COOKIE_LIFETIMES = [
  "SESSION_TTL_SECONDS",
  "STATE_TTL_SECONDS",
  "JOURNEY_TTL_SECONDS",
  "WRITE_RECOVERY_TTL_SECONDS",
  "GUEST_GAMES_TTL_SECONDS",
];

function cookieCalls(text: string): string[] {
  return [
    ...text.matchAll(/\b(?:setSignedCookie|generateSignedCookie|setCookie|generateCookie)\(/g),
  ].map((call) => {
    const start = call.index ?? 0;
    let depth = 0;
    let end = start + call[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    return text.slice(start, end + 1);
  });
}

const PINNED_COOKIE_ORIGINS: Record<string, string[]> = {
  SESSION_TTL_SECONDS: ["src/sessions.ts"],
  STATE_TTL_SECONDS: ["src/auth/state.ts", "src/join/route.ts", "src/join/route-shared.ts"],
  JOURNEY_TTL_SECONDS: ["src/join/route.ts", "src/join/route-shared.ts", "src/return-journey.ts"],
  WRITE_RECOVERY_TTL_SECONDS: ["src/write-recovery.tsx"],
  GUEST_GAMES_TTL_SECONDS: ["src/games/guest-games-route.ts"],
};

type ImportEntry = { local: string; imported: string; source: string };

function importEntries(text: string): ImportEntry[] {
  const entries: ImportEntry[] = [];
  for (const statement of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    for (const part of statement[1]!.split(",")) {
      const specifier = part.trim();
      if (!specifier || specifier.startsWith("type ")) continue;
      const alias = /^(\w+)\s+as\s+(\w+)$/.exec(specifier);
      if (alias) entries.push({ imported: alias[1]!, local: alias[2]!, source: statement[2]! });
      else if (/^\w+$/.test(specifier))
        entries.push({ imported: specifier, local: specifier, source: statement[2]! });
    }
  }
  return entries;
}

function pinnedLifetimeInFile(where: string, fileText: string, name: string | undefined): boolean {
  if (name === undefined || !PINNED_COOKIE_LIFETIMES.includes(name)) return false;
  const origins = PINNED_COOKIE_ORIGINS[name] ?? [];
  if (origins.includes(where))
    return new RegExp(`export\\s+(?:const|let|var)\\s+${name}\\b`).test(fileText);
  return importEntries(fileText).some(
    (entry) =>
      entry.local === name &&
      entry.imported === name &&
      entry.source.startsWith(".") &&
      origins.some((origin) => {
        const base = join(dirname(where), entry.source);
        return origin === base || origin.startsWith(`${base}.`);
      }),
  );
}

function unpinnedCookieCalls(file: string, text: string): string[] {
  const where = relative(root, file);
  return cookieCalls(text).flatMap((call) => {
    if (pinnedLifetimeInFile(where, text, call.match(/maxAge:\s*(\w+)/)?.[1])) return [];
    const lastArg = call.slice(0, -1).split(",").at(-1)?.trim() ?? "";
    if (/^\w+$/.test(lastArg)) {
      const definition = new RegExp(`const ${lastArg} = \\{[\\s\\S]*?\\};`).exec(text)?.[0] ?? "";
      if (pinnedLifetimeInFile(where, text, definition.match(/maxAge:\s*(\w+)/)?.[1])) return [];
    }
    return [`${where}: ${call.replace(/\s+/g, " ").slice(0, 80)}`];
  });
}

function withoutCookieDeletions(text: string): string {
  if (
    !importEntries(text).some(
      (entry) =>
        entry.local === "generateCookie" &&
        entry.imported === "generateCookie" &&
        entry.source === "hono/cookie",
    )
  )
    return text;
  return text.replace(
    /\bgenerateCookie\(\s*\w+\s*,\s*(?:""|'')\s*,\s*\{\s*(?:\.\.\.\w+\s*,\s*)?maxAge:\s*0\s*,?\s*\}\s*\)/g,
    "",
  );
}

const CODEC_AGE_INDEX = new Map([
  ["signedCookieHeader", 3],
  ["setSignedEventCookie", 4],
]);

function isPinnedOrigin(name: string, path: string): boolean {
  return (
    PINNED_COOKIE_LIFETIMES.includes(name) &&
    PINNED_COOKIE_ORIGINS[name]!.some((origin) => origin === path || origin.startsWith(`${path}.`))
  );
}

function unpinnedCodecCalls(where: string, text: string): string[] {
  const ast = parse(text, {
    sourceType: "module",
    plugins: where.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  });
  const writers = new Map<Identifier, number>();
  const namespaces = new Set<Identifier>();
  const lifetimes = new Set<Identifier>();
  for (const node of ast.program.body) {
    if (
      node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "VariableDeclaration"
    ) {
      if (node.declaration.kind !== "const") continue;
      for (const { id, init } of node.declaration.declarations) {
        if (init && id.type === "Identifier" && isPinnedOrigin(id.name, where)) lifetimes.add(id);
      }
    }
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const source = node.source.value;
    if (!source.startsWith(".")) continue;
    const path = join(dirname(where), source);
    const fromCodec = path.replace(/\.(?:ts|js)$/, "") === "src/http/signed-cookie";
    for (const specifier of node.specifiers) {
      if (fromCodec && specifier.type === "ImportNamespaceSpecifier")
        namespaces.add(specifier.local);
      if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
      const { imported, local } = specifier;
      const name = imported.type === "Identifier" ? imported.name : imported.value;
      if (fromCodec) {
        const index = CODEC_AGE_INDEX.get(name);
        if (index !== undefined) writers.set(local, index);
      }
      if (local.name === name && isPinnedOrigin(name, path)) lifetimes.add(local);
    }
  }
  if (!writers.size && !namespaces.size) return [];

  const offenders: string[] = [];
  traverse(ast, {
    "CallExpression|OptionalCallExpression"({ node, scope }) {
      const { callee } = node;
      let index: number | undefined;
      if (callee.type === "Identifier") {
        const binding = scope.getBinding(callee.name);
        if (binding) index = writers.get(binding.identifier);
      } else if (
        (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
        callee.object.type === "Identifier"
      ) {
        const binding = scope.getBinding(callee.object.name);
        if (binding && namespaces.has(binding.identifier)) {
          const { computed, property } = callee;
          if (!computed && property.type === "Identifier")
            index = CODEC_AGE_INDEX.get(property.name);
          else if (computed && property.type === "StringLiteral")
            index = CODEC_AGE_INDEX.get(property.value);
        }
      }
      if (index === undefined) return;
      const age = node.arguments[index];
      const binding = age?.type === "Identifier" && scope.getBinding(age.name);
      if (
        binding &&
        lifetimes.has(binding.identifier) &&
        !node.arguments.slice(0, index).some((arg) => arg.type === "SpreadElement")
      )
        return;
      const call = text.slice(node.start ?? 0, node.end ?? undefined);
      offenders.push(`${where}: ${call.replace(/\s+/g, " ").slice(0, 80)}`);
    },
  });
  return offenders;
}

function cookieLifetimeOffenders(file: string, text: string): string[] {
  const where = relative(root, file);
  const codecCalls = unpinnedCodecCalls(where, text);
  text = withoutCookieDeletions(text);
  if (where === "src/http/signed-cookie.ts") {
    text = text
      .replace('ageSeconds === undefined ? "" : `; Max-Age=${ageSeconds}`', "")
      .replace("...(ageSeconds === undefined ? {} : { maxAge: ageSeconds })", "");
  }
  const expressions = [...text.matchAll(/maxAge:\s*([^,}\n]+)/g)].map((match) => match[1]!.trim());
  return [
    ...expressions.flatMap((expr) => {
      if (!PINNED_COOKIE_LIFETIMES.includes(expr)) return [`${where}: maxAge: ${expr}`];
      if (!pinnedLifetimeInFile(where, text, expr))
        return [
          `${where}: maxAge: ${expr} must come from its pinned module (${(PINNED_COOKIE_ORIGINS[expr] ?? []).join(" or ")})`,
        ];
      return [];
    }),
    ...(/\bmaxAge\s*[,}]/.test(text) ? [`${where}: shorthand maxAge`] : []),
    ...(/\b(?:Max-Age|Expires)=/.test(text) ? [`${where}: raw cookie expiry`] : []),
    ...unpinnedCookieCalls(file, text),
    ...codecCalls,
  ];
}

it("states exactly what Version 12 collects about voice-channel activity", () => {
  const analytics = policyParagraphs(read("content/privacy-policy-v12.md")).find(({ text }) =>
    text.startsWith("- **Discord server, voice, Join-to-Create"),
  );
  expect(analytics?.text).toContain(
    "TWO Bot never listens to, records or stores anyone's voice or audio in voice channels; we only record when someone joins, leaves or moves between voice channels and whether their mute, deafen, camera or screen-share setting is on.",
  );
});

it("states Version 13's price alert and alert email commitments", () => {
  const v13 = read("content/privacy-policy-v13.md");
  const item = (start: string) =>
    policyParagraphs(v13).find(({ text }) => text.startsWith(start))?.text;
  expect(item("- **Price alerts (optional)**")).toContain(
    "All of your alerts are deleted after 12 months with no sign-in.",
  );
  expect(item("- **Alert email address (optional)**")).toContain(
    "An address you have not confirmed is deleted after 7 days.",
  );
  expect(item("Ask anytime to be removed")).toContain("price alerts, your alert email address");
  expect(v13).toContain("We never ask Discord for your email address");
  expect(v13).toContain("Discord OAuth is the only way in.");
});

/** #3588: the prune counts from the protected last sign-in date, never before an uninterrupted start. */
// When each sign-in write records the date: a new session at its insert, a replacement at the
// revocation of the session it replaces (erasure locks sessions before the date).
const SIGN_IN_RECORDED_AT = [
  ["create", "now\\(\\)"],
  ["replace", "coalesce\\(\\(select revoked_at from revoked\\), now\\(\\)\\)"],
] as const;
const RETENTION_START = /from account_retention_start where singleton and interrupted_at is null/;
const PROTECTED_CUTOFF = /cutoff\.started_at < cutoff\.at and r\.protected_at < cutoff\.at/;

describe(`privacy policy v${POLICY_VERSION} numbers are pinned to code`, () => {
  it.each(CLAIMS)('$label states "$phrase" (pinned: $pin)', ({ label, anchor, phrase, pin }) => {
    const paragraph = paragraphNaming(anchor);
    expect(
      mentions(paragraph.text, phrase),
      `${POLICY_FILE} "${paragraph.section}" paragraph "${label}" must state "${phrase}" as a whole phrase (${pin}). ` +
        "Change the policy only as a new numbered version.",
    ).toBe(true);
  });

  it.each(OUT_OF_SCOPE)(
    'lists "$claim" as out of scope ($reason): $anchor',
    ({ anchor, claim }) => {
      expect(mentions(paragraphNaming(anchor).text, claim)).toBe(true);
    },
  );

  it.each(V12_RETENTION)('states "%s" retention as "%s"', (anchor, phrase) => {
    expect(mentions(paragraphNaming(anchor).text, phrase)).toBe(true);
  });

  it("accounts for every duration sentence in the policy: pinned or out of scope", () => {
    const phrasesByParagraph = new Map<string, string[]>();
    const pinParagraph = (anchor: string, phrase: string) => {
      const { text } = paragraphNaming(anchor);
      phrasesByParagraph.set(text, [...(phrasesByParagraph.get(text) ?? []), phrase]);
    };
    for (const { anchor, phrase } of CLAIMS) pinParagraph(anchor, phrase);
    for (const [anchor, phrase] of V12_RETENTION) pinParagraph(anchor, phrase);
    for (const { anchor, claim } of OUT_OF_SCOPE) pinParagraph(anchor, claim);
    const unaccounted = POLICY.flatMap(({ text }) =>
      unaccountedSentences(text, phrasesByParagraph.get(text) ?? []).map((sentence) =>
        sentence.slice(0, 90),
      ),
    );
    expect(unaccounted, `${POLICY_FILE} states a duration that no test pins`).toEqual([]);
  });

  it("does not let a pinned phrase cover a shorter overlapping duration", () => {
    expect(
      unaccountedSentences("Sessions last 120 minutes. Idle seats free after 20 minutes.", [
        "120 minutes",
      ]),
    ).not.toEqual([]);
    expect(
      unaccountedSentences("Stats finish in half a second. Snapshots take a second.", [
        "half a second",
      ]),
    ).not.toEqual([]);
    expect(unaccountedSentences("Sessions last 120 minutes.", ["120 minutes"])).toEqual([]);
  });

  it("keeps the access-log prune floor equal to the retention", () => {
    const floor = Number(
      read("src/jobs/postgres.ts").match(/const accessLog[\s\S]*?interval '(\d+) hours'/)?.[1],
    );
    expect(
      floor,
      `src/jobs/postgres.ts access-log floor must equal ${MEMBER_ACCESS_LOG_RETENTION_DAYS} days; a different floor needs a migration and a policy change`,
    ).toBe(MEMBER_ACCESS_LOG_RETENTION_DAYS * 24);
  });

  it("keeps the account game lists text equal to the wishlist prune and rankings", () => {
    const lists = paragraphNaming("Account game lists (optional)").text;
    const prune =
      read("src/jobs/postgres.ts").match(/memberGameLists: accountTable[\s\S]*?\n {6}\}\),/)?.[0] ??
      "";
    expect(prune).toContain("(statement_timestamp() at time zone 'UTC') - interval '12 months'");
    expect(prune).toMatch(RETENTION_START);
    expect(prune).toMatch(/join account_retention r on r\.user_id = u\.id cross join cutoff/);
    expect(prune).toMatch(
      /cutoff\.started_at < cutoff\.at and r\.protected_at < cutoff\.at\s+and l\.added_at < cutoff\.at/,
    );
    expect(prune).not.toMatch(/updated_at/);
    const sessions = read("src/sessions.ts");
    for (const [write, at] of SIGN_IN_RECORDED_AT) {
      const body = sessions.match(new RegExp(`async ${write}\\([\\s\\S]*?\\n {4}\\},`))?.[0] ?? "";
      expect(body, write).toMatch(
        new RegExp(
          `insert into account_retention \\(user_id, protected_at\\)\\s+values \\(\\$\\{[\\w.]+\\}, ${at}\\)\\s+on conflict \\(user_id\\) do update set\\s+protected_at = greatest\\(account_retention\\.protected_at, excluded\\.protected_at\\)`,
        ),
      );
    }
    expect(prune).toMatch(/l\.alert_set_at is null or l\.alert_set_at < cutoff\.at/);
    expect(prune).toMatch(/s\.created_at >= cutoff\.at/);
    expect(prune).toMatch(/delete from member_game_lists[\s\S]*?e\.list = 'wishlist'/);
    expect(lists).toContain("12 months, counted in UTC calendar months,");
    expect(lists).toContain("Ignore entries have no time limit.");

    const ranks = read("src/games/community-ranks.ts");
    const members = Number(ranks.match(/const MIN_PUBLIC_MEMBERS = (\d+);/)?.[1]);
    const step = Number(ranks.match(/const COUNT_INCREMENT = (\d+);/)?.[1]);
    const wishlists = ranks.match(/wishlists AS \([\s\S]*?GROUP BY list\.igdb_id/)?.[0] ?? "";
    const trending = wishlists.match(
      /added_at BETWEEN now\(\) - interval '(\d+) days' AND now\(\)\) AS trending/,
    )?.[1];
    expect(wishlists).toContain("community_game_snapshots_opt_out IS NOT TRUE");
    expect(lists).toContain(`at least ${members} members count toward it`);
    expect(lists).toContain(`rounded down to a multiple of ${step} before ranking`);
    expect(lists).toContain(`added it in the last ${trending} days`);
    expect(lists).toContain("opted out of community game counts");
  });

  it("keeps the saved edition expiry text equal to the edition prune", () => {
    const lists = paragraphNaming("Account game lists (optional)").text;
    const prune =
      read("src/jobs/postgres.ts").match(/memberGameLists: accountTable[\s\S]*?\n {6}\}\),/)?.[0] ??
      "";
    const editions =
      prune.match(/expired_editions as materialized \([\s\S]*?\), removed_editions/)?.[0] ?? "";
    expect(prune).toMatch(RETENTION_START);
    expect(editions).toMatch(/join account_retention r on r\.user_id = u\.id cross join cutoff/);
    expect(editions).toMatch(PROTECTED_CUTOFF);
    expect(editions).toMatch(/r\.protected_at < cutoff\.at\s+and e\.added_at < cutoff\.at/);
    expect(editions).not.toMatch(/updated_at/);
    expect(editions).toMatch(/s\.created_at >= cutoff\.at/);
    expect(editions).not.toMatch(/member_game_lists/);
    expect(prune).toMatch(/delete from member_game_editions[\s\S]*?from expired_editions/);
    expect(lists).toContain(
      "A saved edition is deleted on the same schedule, counted from when you first saved it and when you last signed in, even if the game is not on your wishlist.",
    );
    const store = read("src/games/account-lists.ts");
    const save = store.match(/async saveEdition[\s\S]*?\n {4}\},/)?.[0] ?? "";
    expect(save).toContain("AND NOT EXISTS (SELECT 1 FROM existing)");
    expect(save).not.toMatch(/ON CONFLICT|UPDATE \$\{editions\}|\.update\(/);
  });

  it("keeps the alert email expiry text equal to the address prune", () => {
    const entry = paragraphNaming("Alert email address (optional)").text;
    const prune =
      read("src/jobs/postgres.ts").match(/memberAlertEmails: accountTable[\s\S]*?\n {4}\),/)?.[0] ??
      "";
    expect(prune).toContain("interval '12 months'");
    expect(prune).toMatch(/e\.confirmed_at is null and e\.expires_at <= statement_timestamp\(\)/);
    expect(prune).toMatch(
      /e\.confirmed_at < cutoff\.at\s+and exists \(\s+select 1 from account_retention r cross join account_retention_start t\s+where r\.user_id = u\.id and r\.protected_at < cutoff\.at\s+and t\.singleton and t\.interrupted_at is null and t\.started_at < cutoff\.at/,
    );
    expect(prune).not.toMatch(/updated_at/);
    expect(prune).toMatch(/s\.created_at >= cutoff\.at/);
    expect(read("src/games/alert-email.ts")).toContain("clock_timestamp() + interval '168 hours'");
    expect(entry).toContain("An address you have not confirmed is deleted after 7 days.");
    expect(entry).toContain(
      "Where the 12-month clean-up is on, a confirmed address is also deleted once 12 months have passed since you confirmed it and since you last signed in, with no sign-in session started in that time.",
    );
    expect(paragraphNaming("Version 16 also describes account game lists").text).toContain(
      "An older record without reliable sign-in history may need a full 12 months from the start of reliable recording before the inactivity clean-up applies to it, even if that means keeping it longer.",
    );
  });

  it("keeps the price alert text equal to the alert record, delivery and prune", () => {
    const entry = paragraphNaming("Price alerts (optional)").text;
    const columns = read("src/db/schema.ts").match(/alert\w*: \w+\("(alert_\w+)"/g) ?? [];
    expect(columns.map((c) => c.match(/"(\w+)"/)?.[1])).toEqual([
      "alert_below_cents",
      "alert_email",
      "alert_discord",
      "alert_set_at",
    ]);
    expect(entry).toContain(
      "whether you want a Discord DM, an email or both, and when you set the alert.",
    );
    expect(entry).not.toMatch(/last sent/i);

    const send = read("src/games/alert-send.ts");
    expect(send).toContain('return outcome === "sent" || outcome === "unknown" ? shown : null;');
    expect(send).toContain(
      'return outcome === "retry" || outcome === "skip" ? null : (message?.shown ?? null);',
    );
    const delivery = read("src/games/alert-delivery.ts");
    expect(delivery).toMatch(
      /SET \$\{sendColumn\} = false,\s+alert_below_cents = CASE WHEN l\.\$\{keepColumn\} THEN l\.alert_below_cents END/,
    );
    expect(entry).toContain(
      "Each alert is used once per delivery method: after we send it, or in some cases try to, we turn that method off.",
    );
    expect(entry).toContain(
      "An alert is deleted when no delivery method is left, when you remove it, when its wishlist entry is removed or cleared, when you move the game to your ignore list, and with your account when it is deleted or erased.",
    );

    const prune =
      read("src/jobs/postgres.ts").match(/memberGameLists: accountTable[\s\S]*?\n {6}\}\),/)?.[0] ??
      "";
    expect(prune).toContain("interval '12 months'");
    expect(prune).toMatch(/l\.added_at < cutoff\.at/);
    expect(prune).toMatch(/\(l\.alert_set_at is null or l\.alert_set_at < cutoff\.at\)/);
    expect(prune).toMatch(/s\.created_at >= cutoff\.at/);
    expect(prune).toMatch(/set alert_below_cents = null, alert_set_at = null/);
    expect(entry).toContain(
      "Where the 12-month clean-up is on, an alert is also deleted once 12 months have passed since you added the game, since you last set the alert and since you last signed in, with no sign-in session started in that time.",
    );
    expect(entry).not.toContain("All of your alerts are deleted after 12 months with no sign-in.");
    expect(paragraphNaming("Account game lists (optional)").text).toContain(
      "For wishlist entries, saved editions, price alerts and confirmed alert email addresses, the 12 months never start before the date we confirmed that sign-ins were being recorded reliably, so older ones may be kept longer. Until that clean-up is on,",
    );
  });

  it("states the last sign-in date only as applying once its recording begins", () => {
    const entry = paragraphNaming("- **Your last sign-in date**").text;
    expect(entry).toMatch(
      /^- \*\*Your last sign-in date\*\* — this applies once we begin recording it, which happens only after this version of the policy takes effect\. Each time you sign in, we save your Discord ID with the date and time, replacing the previous one\./,
    );
    expect(entry).toContain("We keep one date per person, not a history.");
    expect(entry).toContain(
      "We use it only to decide when the 12-month clean-up may delete inactive wishlist entries, saved editions, price alerts and confirmed alert email addresses.",
    );
    expect(entry).toContain(
      "Signing out or the end of your session does not delete it. We keep it until your data is deleted on request.",
    );
    expect(paragraphNaming("Ask anytime to be removed").text).toContain(
      "RSVPs, sign-in sessions, last sign-in date and join attempts",
    );
    expect(paragraphNaming("Version 16 also describes account game lists").text).toContain(
      "It adds a last sign-in date, one per person, which, once we begin recording it, is saved at every sign-in and kept until your data is deleted on request, used only for the 12-month clean-up.",
    );
    expect(entry).toContain(
      "When we confirm this recording is working, anyone who already has a wishlist or ignore list, saved editions or an alert email address but no date yet is given the date of that confirmation instead.",
    );
    // Recording has not started: nothing may say a date was already saved or that every sign-in already saves one.
    expect(POLICY_MARKDOWN).not.toContain("we saved the date of that confirmation");
    expect(POLICY_MARKDOWN).not.toContain("one per person, saved at every sign-in");
    expect(paragraphNaming("Version 16 also describes account game lists").text).toContain(
      "including deletion of wishlist entries, saved editions and price alerts after 12 months without sign-in where that clean-up is on.",
    );
    const sessions = read("src/sessions.ts");
    for (const [write, at] of SIGN_IN_RECORDED_AT) {
      const body = sessions.match(new RegExp(`async ${write}\\([\\s\\S]*?\\n {4}\\},`))?.[0] ?? "";
      expect(body, write).toMatch(
        new RegExp(
          `insert into account_retention \\(user_id, protected_at\\)\\s+values \\(\\$\\{[\\w.]+\\}, ${at}\\)\\s+on conflict \\(user_id\\) do update set`,
        ),
      );
    }
    expect(read("drizzle/1060_account-retention.sql")).toContain(
      '"user_id" text PRIMARY KEY NOT NULL',
    );
    const seed = read("docs/operations/account-retention-start.sql");
    expect(seed).toMatch(
      /select member_id from member_game_lists\s+union select member_id from member_game_editions\s+union select member_id from member_alert_emails/,
    );
    expect(seed).toMatch(/select u\.id, s\.started_at[\s\S]*on conflict \(user_id\) do nothing/);
    const deletes = sourceFiles(resolve(root, "src")).filter((file) =>
      /delete from account_retention/.test(readFileSync(file, "utf8")),
    );
    expect(deletes.map((file) => file.slice(root.length + 1))).toEqual(["src/member-erasure.ts"]);
    expect(read("src/member-erasure.ts")).toMatch(
      /ERASURE_TABLES = \[[\s\S]*"account_retention",\s*\] as const/,
    );
  });

  it("describes the bot welcome record and level reward role choice for staged availability", () => {
    const welcome = paragraphNaming("- **Your welcome record (stored by our Discord bot)**").text;
    expect(welcome).toContain("This record has no scheduled expiry");
    expect(welcome).toContain(
      "Until a server gets the updated welcome, the record is cleared when you leave that server.",
    );
    expect(welcome).toContain("you can still open it yourself with `/reopen`");
    const roles = paragraphNaming("- **Your level reward role choice").text;
    expect(roles).toMatch(
      /^- \*\*Your level reward role choice \(stored by our Discord bot\)\*\* — once level role choices are available in a server,/,
    );
    expect(roles).toContain(
      "Being active, including sitting quietly in voice, never turns them on for you.",
    );
    expect(roles).toContain("Analytics opt-out (`/privacy opt-out`) does not change this choice.");
    expect(roles).toContain(
      "Both records are deleted when your `/privacy delete` request is processed, or when a server's data is purged after the bot is removed from that server.",
    );
    const controls = paragraphNaming("You also have direct self-service opt-out").text;
    expect(controls).toContain(
      "it also clears your welcome record and stops future welcome prompts in that server, and it does not change your level reward role choice.",
    );
    expect(controls).toContain(
      "Once level role choices are available in a server, `/privacy level-roles-opt-in`",
    );
    expect(controls).toContain(
      "your welcome record, your level reward role choice, and opt-out preference rows",
    );
    expect(controls).toContain("completed within 72 hours");
    expect(paragraphNaming("Version 16 also describes account game lists").text).toContain(
      "It also describes two records our Discord bot keeps with no scheduled expiry",
    );
  });

  it("keeps the delisted entry text equal to the writes that clear them", () => {
    const lists = paragraphNaming("Account game lists (optional)").text;
    const store = read("src/games/account-lists.ts");
    const method = (name: string) =>
      store.match(new RegExp(`async ${name}\\([\\s\\S]*?\\n {4}\\},`))?.[0] ?? "";
    for (const write of ["set", "add", "setAlert", "remove"])
      expect(method(write), write).toContain("pruneHidden(memberId");
    for (const write of ["saveEdition", "removeEdition"])
      expect(method(write), write).not.toContain("pruneHidden");
    expect(lists).toContain(
      "Its wishlist or ignore entry is cleared the next time you add, move or remove a game on your wishlist or ignore list, or set or clear a price alert.",
    );
    expect(lists).toContain(
      "Until that clean-up is on, wishlist entries and saved editions stay until you remove them, the game is deleted from our catalog, or your account is deleted.",
    );
  });

  it("keeps the guest cookie text equal to the cookie writes", () => {
    const cookie = paragraphNaming("`__Host-two_guest_games_` cookies remember").text;
    const route = read("src/games/guest-games-route.ts");
    expect(route).toContain('const GUEST_GAME_COOKIE = "__Host-two_guest_games_";');
    expect(route).toContain("`${GUEST_GAME_COOKIE}${game.store}_${game.productId}`");
    expect(route).toMatch(/if \(listed\.has\(offer\)\) return reply\(303, back\);/);
    expect(route).toMatch(/game \? clearedCookieHeader\(cookieName\(game\)\) : null/);
    expect(cookie).toContain("followed by its store and store product");
    expect(cookie).toContain(
      "Removing a saved edition takes it off the list and deletes its cookie.",
    );
    expect(cookie).toContain(
      "they also stay in this browser until you remove them or they expire.",
    );
    expect(cookie).not.toContain("Removing a game takes it off");
    // Save and remove never check sign-in, so the cookie entry and the summary cover members too.
    expect(cookie).toContain("save on a game page whether you are signed in or not.");
    expect(cookie).not.toContain("when you are not signed in");
    const summary = paragraphNaming("Version 16 adds first-party").text;
    expect(summary).toContain("You can save editions whether you are signed in or not.");
    expect(summary).toContain(
      "When you are signed in, you can choose which games to copy to your account wishlist.",
    );
    expect(summary).not.toContain("signed-out visitor");
    expect(cookie).toContain(
      "Saving an edition already on the list, or removing one that is not on it, changes nothing.",
    );
  });

  it("keeps the audit trigger floor equal to the retention", () => {
    const floors = readdirSync(resolve(root, "drizzle"))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .flatMap((file) => {
        const match = read(`drizzle/${file}`).match(
          /CREATE (?:OR REPLACE )?FUNCTION "public"\."audit_rows_append_only"\(\)[\s\S]*?interval '(\d+) hours'/,
        );
        return match ? [Number(match[1])] : [];
      });
    expect(
      floors.at(-1),
      `the latest audit_rows_append_only definition must keep access-log rows ${MEMBER_ACCESS_LOG_RETENTION_DAYS} days`,
    ).toBe(MEMBER_ACCESS_LOG_RETENTION_DAYS * 24);
  });

  it("gives every cookie lifetime in src a pinned constant", () => {
    const offenders = sourceFiles(resolve(root, "src")).flatMap((file) =>
      cookieLifetimeOffenders(file, readFileSync(file, "utf8")),
    );
    expect(offenders, "every cookie lifetime in src must be one of the pinned constants").toEqual(
      [],
    );
  });

  it.each([
    ["signedCookieHeader", "name"],
    ["setSignedEventCookie", "cookies, name"],
  ])("requires a pinned lifetime at %s call sites", (writer, prefix) => {
    const file = resolve(root, "src/example.ts");
    const codec = `import { ${writer} } from "./http/signed-cookie";`;
    const ttl = 'import { SESSION_TTL_SECONDS } from "./sessions";';
    const call = `${writer}(${prefix}, value, secret`;
    expect(
      cookieLifetimeOffenders(file, `${codec}\n${ttl}\n${call}, SESSION_TTL_SECONDS,)`),
    ).toEqual([]);
    expect(
      cookieLifetimeOffenders(
        file,
        `${codec}\n${ttl}\nfunction issue(SESSION_TTL_SECONDS: number) {
          ${call}, SESSION_TTL_SECONDS);
        }`,
      ),
    ).toHaveLength(1);
    expect(cookieLifetimeOffenders(file, `${codec}\n${call}, SESSION_TTL_SECONDS)`)).toHaveLength(
      1,
    );
    expect(cookieLifetimeOffenders(file, `${codec}\n${ttl}\n${call}, 600)`)).toHaveLength(1);
    expect(cookieLifetimeOffenders(file, `${codec}\n${call})`)).toHaveLength(1);
    expect(
      cookieLifetimeOffenders(file, `${codec}\n${ttl}\n${call}, 600, SESSION_TTL_SECONDS)`),
    ).toHaveLength(1);
    expect(
      cookieLifetimeOffenders(
        file,
        `${codec}\n${ttl}\n${writer}(${prefix}, ")", secret, SESSION_TTL_SECONDS)`,
      ),
    ).toEqual([]);
    expect(
      cookieLifetimeOffenders(
        file,
        `import { ${writer} as write } from "./http/signed-cookie.ts";\nwrite(${prefix}, value, secret, 600);`,
      ),
    ).toHaveLength(1);
  });

  it("accepts only the canonical declaration in the lifetime's defining file", () => {
    const source = `
      import { signedCookieHeader } from "./http/signed-cookie";
      export const SESSION_TTL_SECONDS = 7200;
      signedCookieHeader(name, value, secret, SESSION_TTL_SECONDS);
      {
        const SESSION_TTL_SECONDS = 600;
        signedCookieHeader(otherName, value, secret, SESSION_TTL_SECONDS);
      }
    `;
    expect(cookieLifetimeOffenders(resolve(root, "src/sessions.ts"), source)).toEqual([
      "src/sessions.ts: signedCookieHeader(otherName, value, secret, SESSION_TTL_SECONDS)",
    ]);
  });

  it("checks namespace calls to the codec but not namesakes from another module", () => {
    const file = resolve(root, "src/example.ts");
    const source = `
      import * as codec from "./http/signed-cookie";
      import { signedCookieHeader } from "./unrelated/signed-cookie";
      import { signedCookieHeader as write } from "./http/signed-cookie";
      codec.signedCookieHeader(name, value, secret, 600);
      signedCookieHeader(name, value, secret, 600);
      function issue(codec: LocalCodec, write: LocalWriter) {
        codec.signedCookieHeader(name, value, secret, 600);
        write(name, value, secret, 600);
      }
    `;
    expect(cookieLifetimeOffenders(file, source)).toEqual([
      "src/example.ts: codec.signedCookieHeader(name, value, secret, 600)",
    ]);
  });

  it("still rejects a hardcoded expiry in the codec itself", () => {
    const file = resolve(root, "src/http/signed-cookie.ts");
    expect(cookieLifetimeOffenders(file, 'const expiry = "; Max-Age=600";')).toHaveLength(1);
  });

  it("recognizes an explicit empty-cookie deletion rather than a live lifetime", () => {
    const source = [
      'import { generateCookie } from "hono/cookie";',
      'generateCookie(LOGIN_INTENDED_COOKIE, "", { ...options, maxAge: 0 });',
    ].join("\n");
    expect(cookieLifetimeOffenders(resolve(root, "src/example.ts"), source)).toEqual([]);
  });

  it.each([
    { label: "no import", declaration: "" },
    {
      label: "a local-module writer",
      declaration: 'import { generateCookie } from "./cookie";',
    },
    {
      label: "a different local binding",
      declaration: 'import { generateCookie as otherCookie } from "hono/cookie";',
    },
    {
      label: "a different imported writer",
      declaration: 'import { generateSignedCookie as generateCookie } from "hono/cookie";',
    },
  ])("rejects a deletion-shaped call with $label", ({ declaration }) => {
    const source = `${declaration}\ngenerateCookie(name, "", { maxAge: 0 });`;
    expect(cookieLifetimeOffenders(resolve(root, "src/example.ts"), source).length).toBeGreaterThan(
      0,
    );
  });

  it.each([
    'generateCookie(name, "live", { maxAge: 0 });',
    'generateCookie(name, "", { maxAge: 1 });',
    'generateCookie(name, "", { maxAge: 0, ...options });',
    'generateCookie(name, "", { maxAge: 0, maxAge: 31536000 });',
    'generateSignedCookie(name, "", secret, { maxAge: 0 });',
    'setCookie(c, name, "", { maxAge: 0 });',
    'generateCookie(name, "live", options);',
    'generateCookie(name, "", { ...generateCookie(other, "live", { maxAge: 31536000 }), maxAge: 0 });',
    'generateCookie(name, "", { maxAge: 0 }); generateCookie(other, "live", { maxAge: 31536000 });',
  ])("still rejects an unpinned writer: %s", (call) => {
    const source = `import { generateCookie } from "hono/cookie";\n${call}`;
    expect(cookieLifetimeOffenders(resolve(root, "src/example.ts"), source).length).toBeGreaterThan(
      0,
    );
  });

  it("rejects a same-named local constant shadowing a pinned lifetime", () => {
    const rogue = [
      'import { setCookie } from "hono/cookie";',
      "const STATE_TTL_SECONDS = 31536000;",
      "export function attack(c: never, v: string) {",
      '  setCookie(c, "two_oauth_state", v, { maxAge: STATE_TTL_SECONDS });',
      "}",
    ].join("\n");
    const rogueFile = resolve(root, "src/rogue.ts");
    expect(
      cookieLifetimeOffenders(rogueFile, rogue).some((offender) =>
        offender.includes("pinned module"),
      ),
      "a same-named local constant must fail the origin gate",
    ).toBe(true);
    const legit = rogue.replace(
      "const STATE_TTL_SECONDS = 31536000;",
      'import { STATE_TTL_SECONDS } from "./auth/state";',
    );
    expect(cookieLifetimeOffenders(rogueFile, legit)).toEqual([]);
  });
});
