import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { Identifier } from "@babel/types";
import { describe, expect, it } from "vitest";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import {
  JOURNEY_TTL_SECONDS as JOIN_JOURNEY_TTL_SECONDS,
  STATE_TTL_SECONDS as JOIN_STATE_TTL_SECONDS,
} from "../src/join/route-shared";
import { accountGameListsEnabled } from "../src/games/account-list-route";
import { GUEST_GAMES_TTL_SECONDS } from "../src/games/guest-games-route";
import { THROTTLE_COUNTER_RETENTION_MINUTES } from "../src/join/service";
import { MEMBER_ACCESS_LOG_RETENTION_DAYS } from "../src/jobs/constants";
import {
  ACCOUNT_GAME_RETENTION_MONTHS,
  JOIN_ATTEMPT_RETENTION_MONTHS,
} from "../src/jobs/retention";
import { OAUTH_JOURNEY_TTL_SECONDS } from "../src/oauth-journeys";
import { POLICY_FILE, POLICY_VERSION } from "../src/privacy";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import { SESSION_ABSOLUTE_MAX_AGE_SECONDS, SESSION_TTL_SECONDS } from "../src/sessions";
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

const COOKIES = "Secure cookies protect sign-in";
const GAME_LIST_EXPIRY =
  "Wishlist entries and saved game editions are eligible for automatic removal";
const CLAIMS: Claim[] = [
  {
    label: "Saved edition browser cookie",
    anchor: "Each saved edition uses a signed cookie",
    phrase: `${GUEST_GAMES_TTL_SECONDS / 86_400} days`,
    pin: "GUEST_GAMES_TTL_SECONDS, src/games/guest-games-route.ts",
  },
  {
    label: "Game list inactivity",
    anchor: GAME_LIST_EXPIRY,
    phrase: `you have gone more than ${ACCOUNT_GAME_RETENTION_MONTHS} months without signing in`,
    pin: "ACCOUNT_GAME_RETENTION_MONTHS, src/jobs/retention.ts",
  },
  {
    label: "Rate-limit counters",
    anchor: "Counters used to limit requests",
    phrase: `${spell(THROTTLE_COUNTER_RETENTION_MINUTES)} minutes`,
    pin: "THROTTLE_COUNTER_RETENTION_MINUTES, src/http/throttle.ts",
  },
  {
    label: "Idle session",
    anchor: COOKIES,
    phrase: `${spell(SESSION_TTL_SECONDS / 3600)} hours idle`,
    pin: "SESSION_TTL_SECONDS, src/sessions.ts",
  },
  {
    label: "Absolute session age cap",
    anchor: COOKIES,
    phrase: `${SESSION_ABSOLUTE_MAX_AGE_SECONDS / 3600} hours from sign-in`,
    pin: "SESSION_ABSOLUTE_MAX_AGE_SECONDS, src/sessions.ts",
  },
  ...(
    [
      [OAUTH_STATE_TTL_SECONDS, "STATE_TTL_SECONDS, src/auth/state.ts"],
      [OAUTH_JOURNEY_TTL_SECONDS, "OAUTH_JOURNEY_TTL_SECONDS, src/oauth-journeys.ts"],
      [JOIN_STATE_TTL_SECONDS, "STATE_TTL_SECONDS, src/join/route-shared.ts"],
      [JOIN_JOURNEY_TTL_SECONDS, "JOURNEY_TTL_SECONDS, src/join/route-shared.ts"],
      [RETURN_JOURNEY_TTL_SECONDS, "JOURNEY_TTL_SECONDS, src/return-journey.ts"],
      [WRITE_RECOVERY_TTL_SECONDS, "WRITE_RECOVERY_TTL_SECONDS, src/write-recovery.tsx"],
    ] as const
  ).map(([seconds, pin]) => ({
    label: "Temporary cookies",
    anchor: COOKIES,
    phrase: `up to ${spell(seconds / 60)} minutes`,
    pin,
  })),
  {
    label: "Join attempts",
    anchor: "of join attempts, raw presence",
    phrase: `${JOIN_ATTEMPT_RETENTION_MONTHS} months of join attempts`,
    pin: "JOIN_ATTEMPT_RETENTION_MONTHS, src/jobs/retention.ts",
  },
  {
    label: "Latest sign-in date",
    anchor: "We keep the date of your latest sign-in",
    phrase: `${ACCOUNT_GAME_RETENTION_MONTHS} months without a sign-in`,
    pin: "ACCOUNT_GAME_RETENTION_MONTHS, src/jobs/retention.ts",
  },
  {
    label: "Price alerts",
    anchor: "Price alerts end on removal",
    phrase: `${ACCOUNT_GAME_RETENTION_MONTHS} months without sign-in`,
    pin: "ACCOUNT_GAME_RETENTION_MONTHS, src/jobs/retention.ts",
  },
];

const RETENTION = [
  ["of join attempts, raw presence", "25 months of detailed attendance"],
  ["of join attempts, raw presence", "25-month schedule"],
  ["Member access logs and cached", "two-year schedule"],
  ["Member access logs and cached", "three-year schedule"],
  ["Price alerts end on removal", "seven days"],
] as const;

const OUT_OF_SCOPE = [
  {
    anchor: "Member access logs and cached",
    claim: "90 days or two years after closing",
    reason: "bot-owned, support transcript retention in two-bot-next",
  },
  {
    anchor: "Cloudflare request, error, trace",
    claim: "within seven days",
    reason: "external Cloudflare Workers Logs retention",
  },
  {
    anchor: "Cloudflare request, error, trace",
    claim: "seven days of detailed web measurements",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "Cloudflare request, error, trace",
    claim: "six months of trends",
    reason: "external Cloudflare Web Analytics retention",
  },
  {
    anchor: "Cloudflare request, error, trace",
    claim: "three months",
    reason: "external Cloudflare Workers Analytics Engine retention",
  },
  {
    anchor: "Music settings, favorites and playlists",
    claim: "up to 90 days",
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
  STATE_TTL_SECONDS: ["src/auth/state.ts", "src/join/route-shared.ts"],
  JOURNEY_TTL_SECONDS: ["src/join/route-shared.ts", "src/return-journey.ts"],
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

  it.each(RETENTION)('states "%s" retention as "%s"', (anchor, phrase) => {
    expect(mentions(paragraphNaming(anchor).text, phrase)).toBe(true);
  });

  it("accounts for every duration sentence in the policy: pinned or out of scope", () => {
    const phrasesByParagraph = new Map<string, string[]>();
    const pinParagraph = (anchor: string, phrase: string) => {
      const { text } = paragraphNaming(anchor);
      phrasesByParagraph.set(text, [...(phrasesByParagraph.get(text) ?? []), phrase]);
    };
    for (const { anchor, phrase } of CLAIMS) pinParagraph(anchor, phrase);
    for (const [anchor, phrase] of RETENTION) pinParagraph(anchor, phrase);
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

  it("keeps saved-edition cookies off in production until the policy states their lifetime", () => {
    const { vars } = readWranglerConfig(read("web/wrangler.production.jsonc"));
    // The file cannot show IGDB_GAMES_ENABLED: ci/production-kit-config.mjs leaves it to the live
    // Worker. Assume it is on, or this guard never fires.
    const enabled = (flags: Record<string, string>) =>
      accountGameListsEnabled({ ...vars, ...flags, IGDB_GAMES_ENABLED: "true" });
    const activation = { STEAM_LINKING_ENABLED: "true", ACCOUNT_GAME_LISTS_ENABLED: "true" };
    expect(enabled(activation), "these two flags turn it on").toBe(true);

    const stated = mentions(POLICY_MARKDOWN, `${GUEST_GAMES_TTL_SECONDS / 86_400} days`);
    expect(enabled({}) && !stated, "state the 365 days in the policy first").toBe(false);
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

  it("allows the fixed-scope cookie clearer", () => {
    const source = [
      'import { clearedCookieHeader } from "./http/signed-cookie";',
      "clearedCookieHeader(LOGIN_INTENDED_COOKIE);",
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
      declaration: 'import { generateCookie as otherCookie } from "./cookie-writer";',
    },
    {
      label: "a different imported writer",
      declaration: 'import { generateSignedCookie as generateCookie } from "./cookie-writer";',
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
    const source = `import { generateCookie } from "./cookie-writer";\n${call}`;
    expect(cookieLifetimeOffenders(resolve(root, "src/example.ts"), source).length).toBeGreaterThan(
      0,
    );
  });

  it("rejects a same-named local constant shadowing a pinned lifetime", () => {
    const rogue = [
      'import { setCookie } from "./cookie-writer";',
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
