#!/usr/bin/env node
import { existsSync, globSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WRANGLER_EXE = /(?:^|\/)wrangler(?:\.js)?(?:@[\w.^~+-]+)?$/;
const LITERAL_ENV = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LITERAL_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|<[A-Za-z0-9._-]+>)$/;
// Keep an unknown expansion nonliteral when scanning an assembled child script.
const SHELL_EXPANSION = "$?";
const NEED = {
  none: "literal --env/-e",
  name: "literal --env/-e or --name",
  positional: "literal --env/-e or worker name",
};
const SUBCOMMANDS =
  "versions secret put:name,versions secret delete:name,versions secret bulk:name,versions secret list:name,versions deploy:name,versions list:name,versions view:name,versions upload:none,triggers deploy:none,secret put:name,secret delete:name,secret bulk:name,secret list:name,deployments list:name,deployments status:name,deployments view:name,deploy:none,rollback:name,delete:name,tail:positional"
    .split(",")
    .map((r) => ({ parts: r.split(":")[0].split(" "), exempt: r.split(":")[1] }));
const VALUE_OPTIONS = new Set(
  "-c --config -e --env --cwd --env-file --profile --name -m --message --tag --outdir --outfile --assets --var --define --alias --jsx-factory --jsx-fragment --tsconfig --compatibility-date --compatibility-flags --compatibility-flag --secrets-file --format --triggers --schedule --schedules --routes --route --zone --zones --zone-id --zone-ids --durable-objects-code-update-mode --preview-alias --version-id --percentage --search --ip --port --header --status --method --sampling-rate -d --dispatch-namespace".split(
    " ",
  ),
);
const SHELL_FENCE = /^(?:sh|bash|dash|zsh|ksh|shell|shell-session|console)?$/i;
const SHELL_PREFIX = /^(?:(?:\$|!|if|then|elif|else|while|until|do|coproc)$|[A-Za-z_]\w*\+?=)/;
const COMMAND_RUNNER = /^(?:npx|npm|pnpm|yarn|bun|bunx|node)$/;
const SHELL_COMMAND = /^(?:sh|bash|dash|zsh|ksh)$/;
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
const WRAPPER_OPTIONS = new Map([
  [
    "sudo",
    "-u --user -g --group -h --host -p --prompt -r --role -t --type -C --close-from -R --chroot -D --chdir -T --command-timeout",
  ],
  ["env", "-u --unset -C --chdir -P --path -a --argv0"],
  [
    "xargs",
    "-n --max-args -P --max-procs -I --replace -L --max-lines -s --max-chars -d --delimiter -a --arg-file -E --eof",
  ],
  ["exec", "-a"],
  ["command", ""],
  ["corepack", ""],
  ["time", "-o --output -f --format"],
  ["flock", "-w --timeout -E --conflict-exit-code"],
  ["timeout", "-s --signal -k --kill-after"],
  ["nice", "-n --adjustment"],
  ["nohup", ""],
]);
// Only operand-free flags can precede a short option taking a separate value.
// Once a value-taking flag appears, any remaining characters are its operand.
const WRAPPER_FLAG_PREFIXES = new Map([
  ["env", /^-[iv]+$/],
  ["exec", /^-[cl]+$/],
  ["flock", /^-[sxunoF]+$/],
  ["sudo", /^-[AbBEHikKnNPSs]+$/],
  ["xargs", /^-[0oprtx]+$/],
]);
const PNPM_GLOBAL_VALUE_OPTIONS = new Set(
  "-C --dir -F --filter --filter-prod --reporter --loglevel --color --prefix --test-pattern --changed-files-ignore-pattern --workspace-packages".split(
    " ",
  ),
);
const PNPM_DLX_VALUE_OPTIONS = new Set([
  ...PNPM_GLOBAL_VALUE_OPTIONS,
  "--package",
  "--allow-build",
  "--cpu",
  "--libc",
  "--os",
  "--use-node-version",
]);
const PNPM_CLUSTER = /^-+[sdLrqhH?vflpgSDPEOwiCFc]+$/;
const PNPM_OTHER_OPTIONS = [
  "--parseable",
  "--stream",
  "--aggregate-output",
  "--use-stderr",
  "--ignore-workspace",
  "--workspace-root",
  "--include-workspace-root",
  "--fail-if-no-match",
  "--shell-mode",
  "--recursive",
];
const PNPM_EXEC_OPTIONS = [
  ...PNPM_OTHER_OPTIONS,
  "--reverse",
  "--reporter-hide-prefix",
  "--report-summary",
  "--resume-from",
  "--workspace-concurrency",
  "--sort",
  "--bail",
  "--unsafe-perm",
];

// nopt checks full names and shorthand clusters before unique long prefixes.
function pnpmOption(option, values) {
  if (option.includes("=") || PNPM_CLUSTER.test(option)) return option;
  const prefix = option.replace(/^-+/, "--");
  if (values.has(prefix)) return prefix;
  const others = values === PNPM_DLX_VALUE_OPTIONS ? PNPM_OTHER_OPTIONS : PNPM_EXEC_OPTIONS;
  const matches = [...values, ...others].filter((key) => key.startsWith(prefix));
  return matches.length === 1 ? matches[0] : option;
}

const YARN_DLX_VALUE_OPTIONS = new Set(["-p", "--package"]);
// npm's pure-Boolean configuration keys (plus npm 11's shrinkwrap) and shorthands.
const NPM_BOOL_OPTIONS = new Set(
  [
    "all allow-same-version allow-scripts-pending allow-scripts-pin allow-unused-patches audit bin-links bypass-2fa color commit-hooks dangerously-allow-all-scripts description dev diff-ignore-all-space diff-name-only diff-no-prefix diff-text dry-run",
    "engine-strict expect-results force foreground-scripts format-package-lock fund git-tag-version global global-style if-present ignore-existing ignore-extension ignore-patch-failures ignore-scripts include-attestations include-staged include-workspace-root init-private install-links json",
    "keep-edit-dir legacy-bundling legacy-peer-deps link long offline omit-lockfile-registry-resolved optional package-lock package-lock-only packages-all parseable prefer-dedupe prefer-offline prefer-online production progress provenance read-only rebuild-bundle save save-bundle save-dev save-exact save-optional save-peer save-prod",
    "shrinkwrap sign-git-commit sign-git-tag strict-allow-scripts strict-npmrc strict-peer-deps strict-ssl timing unicode update-notifier usage version versions workspaces workspaces-update yes",
  ]
    .join(" ")
    .split(" "),
);
const NPM_VALUED_OPTIONS = new Set(
  [
    "_auth access allow-directory allow-file allow-git allow-remote allow-scripts also audit-level auth-type before browser ca cache cache-max cache-min cafile call cert cidr cpu depth diff diff-dst-prefix diff-src-prefix diff-unified edit-dir editor expect-result-count expires extension-file",
    "fetch-retries fetch-retry-factor fetch-retry-maxtimeout fetch-retry-mintimeout fetch-timeout git global-ignore-file globalconfig heading https-proxy include init-author-email init-author-name init-author-url init-license init-module init-type init-version init.author.email init.author.name init.author.url init.license init.module init.version",
    "install-strategy key libc local-address location lockfile-version loglevel logs-dir logs-max maxsockets message min-release-age min-release-age-exclude name node-gyp node-options noproxy omit only orgs orgs-permission os otp pack-destination package packages packages-and-scopes-permission password patches-dir prefix preid provenance-file proxy",
    "registry replace-registry-host save-prefix sbom-format sbom-type scope scopes script-shell searchexclude searchlimit searchopts searchstaleness shell tag tag-version-prefix to token-description umask user-agent userconfig viewer which workspace",
  ]
    .join(" ")
    .split(" "),
);
const NPM_NULLABLE_BOOL_OPTIONS = new Set(
  "expect-results optional production workspaces yes".split(" "),
);
const NPM_SHORTHANDS = {
  "enjoy-by": ["--before"],
  d: ["--loglevel", "info"],
  dd: ["--loglevel", "verbose"],
  ddd: ["--loglevel", "silly"],
  quiet: ["--loglevel", "warn"],
  q: ["--loglevel", "warn"],
  s: ["--loglevel", "silent"],
  silent: ["--loglevel", "silent"],
  verbose: ["--loglevel", "verbose"],
  desc: ["--description"],
  help: ["--usage"],
  local: ["--no-global"],
  n: ["--no-yes"],
  no: ["--no-yes"],
  porcelain: ["--parseable"],
  readonly: ["--read-only"],
  reg: ["--registry"],
  iwr: ["--include-workspace-root"],
  ws: ["--workspaces"],
  a: ["--all"],
  c: ["--call"],
  f: ["--force"],
  g: ["--global"],
  L: ["--location"],
  l: ["--long"],
  m: ["--message"],
  p: ["--parseable"],
  C: ["--prefix"],
  S: ["--save"],
  B: ["--save-bundle"],
  D: ["--save-dev"],
  E: ["--save-exact"],
  O: ["--save-optional"],
  P: ["--save-prod"],
  "?": ["--usage"],
  H: ["--usage"],
  h: ["--usage"],
  v: ["--version"],
  w: ["--workspace"],
  y: ["--yes"],
};
const NPM_ALL_OPTIONS = [...NPM_BOOL_OPTIONS, ...NPM_VALUED_OPTIONS];
const NPM_ALL_SHORTHANDS = Object.keys(NPM_SHORTHANDS);
const NPM_SINGLE_SHORTHANDS = new Set(NPM_ALL_SHORTHANDS.filter((key) => key.length === 1));
const NPX_REMOVED_SWITCHES = new Set(["always-spawn", "ignore-existing", "shell-auto-fallback"]);
const NPX_REMOVED_OPTS = new Set(["npm", "node-arg", "n"]);
const NPX_SWITCHES = new Set([
  ...NPX_REMOVED_SWITCHES,
  ...NPM_BOOL_OPTIONS,
  "browser",
  "no-install",
  "quiet",
  "q",
  "version",
  "v",
  "help",
  "h",
]);
const NPX_OPTS = new Set([
  ...NPX_REMOVED_OPTS,
  "package",
  "p",
  "cache",
  "userconfig",
  "call",
  "c",
  "shell",
]);

function npmShorthandInfo(key) {
  const expanded = NPM_SHORTHANDS[key];
  const target = expanded[0].replace(/^--(?:no-)?/, "");
  const preset = expanded.length > 1;
  const isSwitch = preset || NPM_BOOL_OPTIONS.has(target);
  return {
    key: target,
    isSwitch,
    isCall: !preset && target === "call",
    acceptsBoolValue: isSwitch && !preset,
    acceptsNull: !preset && NPM_NULLABLE_BOOL_OPTIONS.has(target),
  };
}

// Mirror npm's nopt resolution: exact keys, shorthands, single-letter clusters, then unique abbreviations.
function npmOption(rawKey) {
  if (NPM_BOOL_OPTIONS.has(rawKey)) {
    return {
      key: rawKey,
      isSwitch: true,
      acceptsBoolValue: true,
      acceptsNull: NPM_NULLABLE_BOOL_OPTIONS.has(rawKey),
    };
  }
  if (NPM_VALUED_OPTIONS.has(rawKey)) {
    return { key: rawKey, isSwitch: false, isCall: rawKey === "call" };
  }
  if (Object.hasOwn(NPM_SHORTHANDS, rawKey)) return npmShorthandInfo(rawKey);
  if (rawKey.length >= 2 && [...rawKey].every((ch) => NPM_SINGLE_SHORTHANDS.has(ch))) {
    const last = rawKey.at(-1);
    const prefixAllowsCall = [...rawKey.slice(0, -1)].every(
      (ch) => ch === "c" || ch === "m" || npmShorthandInfo(ch).isSwitch,
    );
    const lastInfo = npmShorthandInfo(last);
    if (lastInfo.isCall && !prefixAllowsCall) return { key: lastInfo.key, isSwitch: false };
    return lastInfo;
  }
  const optionMatches = NPM_ALL_OPTIONS.filter((key) => key.startsWith(rawKey));
  if (optionMatches.length === 1) {
    const key = optionMatches[0];
    const isSwitch = NPM_BOOL_OPTIONS.has(key);
    return {
      key,
      isSwitch,
      isCall: key === "call",
      acceptsBoolValue: isSwitch,
      acceptsNull: isSwitch && NPM_NULLABLE_BOOL_OPTIONS.has(key),
    };
  }
  const shortMatches = NPM_ALL_SHORTHANDS.filter((key) => key.startsWith(rawKey));
  if (shortMatches.length === 1) return npmShorthandInfo(shortMatches[0]);
  if (/^no-/i.test(rawKey)) {
    const stripped = rawKey.replace(/^(?:no-)+/i, "");
    const strippedMatches = NPM_ALL_OPTIONS.filter((key) => key.startsWith(stripped));
    const key =
      NPM_BOOL_OPTIONS.has(stripped) || NPM_VALUED_OPTIONS.has(stripped)
        ? stripped
        : strippedMatches.length === 1
          ? strippedMatches[0]
          : stripped;
    return {
      key,
      isSwitch: true,
      acceptsBoolValue: true,
      acceptsNull: NPM_NULLABLE_BOOL_OPTIONS.has(key),
    };
  }
  // nopt treats unknown and ambiguous options without "=" as Boolean switches.
  return { key: rawKey, isSwitch: true, acceptsBoolValue: true, acceptsNull: false };
}

// Mirror npx-cli.js: rewrite removed/aliased flags, insert "--" before the first
// positional argument, then hand the rewritten vector to npm exec's nopt parser.
function rewriteNpxArgs(tokens, start) {
  const args = tokens.slice(start + 1).map((token, offset) => ({
    value: token.value,
    scriptValue: token.scriptValue,
    origIndex: start + 1 + offset,
  }));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.value === "--") break;
    if (!arg.value.startsWith("-")) {
      args.splice(i, 0, { value: "--", scriptValue: "--", origIndex: -1 });
      break;
    }
    const eq = arg.value.indexOf("=");
    const key = (eq >= 0 ? arg.value.slice(0, eq) : arg.value).replace(/^-+/, "");
    const suffix = eq >= 0 ? arg.value.slice(eq) : "";
    const scriptSuffix = eq >= 0 ? arg.scriptValue.slice(arg.scriptValue.indexOf("=")) : "";
    if (key === "p") {
      args[i] = {
        value: `--package${suffix}`,
        scriptValue: `--package${scriptSuffix}`,
        origIndex: arg.origIndex,
      };
    } else if (key === "shell") {
      args[i] = {
        value: `--script-shell${suffix}`,
        scriptValue: `--script-shell${scriptSuffix}`,
        origIndex: arg.origIndex,
      };
    } else if (key === "no-install") {
      args[i] = { value: "--yes=false", scriptValue: "--yes=false", origIndex: arg.origIndex };
    } else if (
      Object.hasOwn(NPM_SHORTHANDS, key) &&
      !NPX_REMOVED_SWITCHES.has(key) &&
      !NPX_REMOVED_OPTS.has(key)
    ) {
      const expanded = NPM_SHORTHANDS[key].map((value) => ({
        value,
        scriptValue: value,
        origIndex: arg.origIndex,
      }));
      if (eq >= 0) {
        expanded.push({
          value: suffix.slice(1),
          scriptValue: scriptSuffix.slice(1),
          origIndex: arg.origIndex,
        });
      }
      args.splice(i, 1, ...expanded);
      i--;
      continue;
    }
    const isRemoved = NPX_REMOVED_SWITCHES.has(key) || NPX_REMOVED_OPTS.has(key);
    if (isRemoved) {
      args.splice(i, 1);
      i--;
    }
    if (
      eq < 0 &&
      !NPX_SWITCHES.has(key) &&
      (NPX_OPTS.has(key) || (args[i + 1] && !args[i + 1].value.startsWith("-")))
    ) {
      if (isRemoved) args.splice(i + 1, 1);
      else i++;
    }
  }
  return args;
}
const TOK_RE =
  /\\\n|\n|[ \t]+|\$'(?:\\[\s\S]|[^'\\])*'|'(?:[^']*)'|"|\$\(|&&|\|\||\|&|&>>?|[;|&(){}`]|<[A-Za-z0-9._-]+>(?=$|[\s;|&(){}])|(?:\d|\\\n)*(?:<<<|<<-?|>>|>&|<&|<>|>\||[<>])|(?:\\.|\$(?![('])|[^\s'"\\;|&()<>`$])+/g;
const PLACEHOLDER_RE = /^<[A-Za-z0-9._-]+>$/;
// Braces are ordinary words unless the compound-command parser recognizes a group.
const SEP_RE = /^(\$\(|&&|\|\||\|&|[;|&()`])$/;
const REDIR_RE = /^\d*(?:<<<|<<-?|>>|&>>|&>|>&|<&|<>|>\||[<>])$/;
const isOpt = (t) => !/^['"\\]/.test(t.raw) && t.value.startsWith("-");
const nl = (s) => (s.match(/\n/g) ?? []).length;

function splitEnvString(text) {
  if (text === undefined || /[\\$]/.test(text)) return null;
  const words = /[ \t\n]+|(?:'[^']*'|"[^"]*"|[^ \t\n'"])+/gy;
  const tokens = [];
  let end = 0;
  for (let match; (match = words.exec(text)) !== null; ) {
    const raw = match[0];
    end = words.lastIndex;
    if (/^\s+$/.test(raw)) continue;
    if (raw.startsWith("#")) return tokens;
    const value = raw.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double);
    tokens.push({ raw, value, scriptValue: value });
  }
  return end === text.length ? tokens : null;
}

function commandStart(tokens, start = 0) {
  let index = start;
  let coproc = false;
  let inPrefixes = true;
  while (tokens[index]) {
    const token = tokens[index];
    if (SHELL_PREFIX.test(token.raw)) {
      if (inPrefixes && token.raw === "coproc") coproc = true;
      index++;
      continue;
    }

    if (token.value === "builtin") {
      inPrefixes = false;
      index++;
      if (tokens[index]?.value === "--") index++;
      if (![".", "source", "eval", "command", "exec", "builtin"].includes(tokens[index]?.value))
        return { index: -1, coproc };
      continue;
    }
    const wrapper = token.value.split("/").at(-1);
    if (!WRAPPER_OPTIONS.has(wrapper)) return { index, coproc };
    if (wrapper !== "time") inPrefixes = false;
    const options = WRAPPER_OPTIONS.get(wrapper).split(" ");
    index++;
    while (tokens[index]?.value.startsWith("-")) {
      const option = tokens[index].value;
      if (wrapper === "command" && /^-[pvV]*[vV][pvV]*$/.test(option)) return { index: -1, coproc };
      const split = wrapper === "env" && /^(?:-[iv]*S|--split-string(?:=|$))/.exec(option);
      if (split) {
        const separate = option === "--split-string" || /^-[iv]*S$/.test(option);
        const text = separate
          ? tokens[index + 1]?.scriptValue
          : tokens[index].scriptValue.slice(split[0].length);
        const words = splitEnvString(text);
        if (!words) return { index: -1, coproc };
        tokens.splice(index, separate ? 2 : 1, ...words);
        continue;
      }
      const groupedValue =
        WRAPPER_FLAG_PREFIXES.get(wrapper)?.test(option.slice(0, -1)) &&
        options.includes(`-${option.at(-1)}`);
      index += options.includes(option) || groupedValue ? 2 : 1;
      if (option === "--") break;
    }
    if (wrapper === "env") {
      while (tokens[index] && /^[^=]+=/.test(tokens[index].value)) index++;
    }
    if (wrapper === "corepack" && !packageInvocation(tokens, index)) return { index: -1, coproc };
    if (wrapper === "timeout") index++;
    if (wrapper === "flock") {
      index++; // Lock file or directory.
      if (tokens[index]?.value === "-c" || tokens[index]?.value === "--command") {
        return { index, script: tokens[index + 1]?.scriptValue ?? "", coproc };
      }
    }
  }
  return { index: -1, coproc };
}

function pnpmShellMode(options) {
  // pnpm strips config. in insertion order, then camel-cases the remaining keys.
  // Overwriting an existing key in either pass preserves its original position.
  const normalized = new Map();
  for (const [key, value] of options) normalized.set(key.replace(/^config\./, ""), value);
  let enabled = false;
  for (const [key, value] of normalized) {
    const words = key
      .trim()
      .replace(/([a-z])([A-Z])/g, "$1-$2")
      .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
      .toLowerCase()
      .split(/[_. -]+/)
      .filter(Boolean);
    if (words.join("-") === "shell-mode") enabled = value;
  }
  return enabled;
}

function packageInvocation(tokens, start) {
  const runner = tokens[start]?.value
    .split("/")
    .at(-1)
    .replace(/@[\w.^~+-]+$/, "");
  let index = start + 1;
  if (runner === "pnpm" || runner === "yarn") {
    const shellOptions = new Map();
    let terminated = false;
    const consumeOptions = (valueOptions) => {
      if (terminated) return;
      while (tokens[index]?.value.startsWith("-") && tokens[index].value !== "--") {
        const raw = tokens[index].value;
        const option = runner === "pnpm" ? pnpmOption(raw, valueOptions) : raw;
        // pnpm accepts bare --color as well as an explicit Boolean or "always".
        if (runner === "pnpm" && option === "--color") {
          index++;
          if (["true", "false", "always"].includes(tokens[index]?.value)) index++;
          continue;
        }
        if (valueOptions.has(option)) {
          index += 2;
          continue;
        }
        index++;
        if (runner !== "pnpm") continue;
        const [name, inline] = option.split("=", 2);
        // pnpm's nopt expands a cluster only if every letter is a shorthand.
        // Only the last flag can consume an explicit operand.
        const cluster = PNPM_CLUSTER.test(name);
        if (cluster && name.slice(1, -1).includes("c")) shellOptions.set("shell-mode", true);
        if (cluster && /[CF]$/.test(name)) {
          if (inline === undefined) index++;
          continue;
        }
        const next = tokens[index]?.value;
        const separate = inline === undefined && (next === "true" || next === "false");
        if (separate) index++;
        const enabled = (inline ?? (separate ? next : "true")) === "true";
        // nopt expands bare sh as two flags before removing no- prefixes.
        // pnpm strips config. after abbreviation resolution, then camel-cases the key.
        const [, negated, key] = /^-+(?:no-no-)*(no-)?(.*)$/is.exec(name);
        if (cluster) {
          if (name.endsWith("c")) shellOptions.set("shell-mode", enabled);
        } else if (key.startsWith("sh") && "shell-mode".startsWith(key)) {
          shellOptions.set("shell-mode", negated ? !enabled : enabled);
        } else if (key.startsWith("config.")) {
          // Node rejects the array nopt builds for repeated untyped shell options.
          const value = inline?.trim() ?? (separate ? next : "true");
          const active = negated ? !enabled : !["", "false", "null"].includes(value);
          shellOptions.set(key, !shellOptions.has(key) && active);
        }
      }
      if (runner === "pnpm" && tokens[index]?.value === "--") {
        terminated = true;
        index++;
      }
    };
    const consumeGlobalOptions = (options) => {
      consumeOptions(options);
      if (runner === "pnpm" && /^(?:recursive|multi|m)$/.test(tokens[index]?.value)) {
        index++;
        consumeOptions(options);
      }
    };
    consumeGlobalOptions(PNPM_GLOBAL_VALUE_OPTIONS);
    // Before dlx, a value option such as --rep may be ambiguous only in exec.
    // Retry with dlx's option table only if it actually leads to dlx.
    if (runner === "pnpm" && !["exec", "dlx", "wrangler"].includes(tokens[index]?.value)) {
      index = start + 1;
      shellOptions.clear();
      terminated = false;
      consumeGlobalOptions(PNPM_DLX_VALUE_OPTIONS);
      if (tokens[index]?.value !== "dlx") return undefined;
    }
    const subcommand = tokens[index]?.value;
    // With no package script named wrangler, pnpm dispatches the local binary.
    if (runner === "pnpm" && subcommand === "wrangler") return { index };
    if (subcommand !== "exec" && subcommand !== "dlx") return undefined;
    index++;
    if (subcommand === "dlx") {
      consumeOptions(runner === "pnpm" ? PNPM_DLX_VALUE_OPTIONS : YARN_DLX_VALUE_OPTIONS);
    }
    // pnpm exec strips its own separator even after global option parsing ended.
    if ((subcommand === "exec" || !terminated) && tokens[index]?.value === "--") index++;
    if (shellOptions.size && pnpmShellMode(shellOptions))
      return {
        index,
        script: tokens
          .slice(index)
          .map(({ scriptValue }) => scriptValue)
          .join(" "),
      };
    return { index };
  }
  if (runner !== "npm" && runner !== "npx") return undefined;
  // npm accepts the same configuration options before and after exec. npx rewrites
  // its front-end flags and inserts "--" before delegating to npm exec's nopt parser.
  const args =
    runner === "npx"
      ? rewriteNpxArgs(tokens, start)
      : tokens.slice(start + 1).map((token, offset) => ({
          value: token.value,
          scriptValue: token.scriptValue,
          origIndex: start + 1 + offset,
        }));
  const isNpmExec = (value) => value === "exec" || value === "exe" || value === "x";
  let needsExec = runner === "npm";
  let pendingCall;
  let firstPositional;
  let i = 0;
  while (args[i]) {
    const option = args[i];
    if (!option.value.startsWith("-")) {
      if (needsExec) {
        if (!isNpmExec(option.value)) return undefined;
        needsExec = false;
      } else {
        firstPositional ??= option.origIndex;
      }
      i++;
      continue;
    }
    if (option.value === "--" || /^-{2,}$/.test(option.value)) {
      i++;
      if (needsExec) {
        if (!isNpmExec(args[i]?.value)) return undefined;
        needsExec = false;
        i++;
      }
      break;
    }
    const eq = option.value.indexOf("=");
    const rawKey = (eq >= 0 ? option.value.slice(0, eq) : option.value).replace(/^-+/, "");
    const resolved = npmOption(rawKey);
    if (resolved.isCall) {
      // nopt splits "=" before String validation, trims string values, refuses a
      // following -flag, and turns a bare --call before "--" or EOF into "true".
      if (eq >= 0) {
        const rawVal = option.value.slice(eq + 1);
        const scriptVal = option.scriptValue.slice(option.scriptValue.indexOf("=") + 1);
        if (/^-{2,}$/.test(rawVal)) {
          pendingCall = { index: option.origIndex, script: "true" };
          i++;
          break;
        }
        if (/^-{1,2}[^-]+/.test(rawVal)) {
          pendingCall = undefined;
          args.splice(i + 1, 0, {
            value: rawVal,
            scriptValue: scriptVal,
            origIndex: option.origIndex,
          });
          i++;
          continue;
        }
        const trimmed = scriptVal.trim();
        pendingCall = trimmed ? { index: option.origIndex, script: trimmed } : undefined;
        i++;
        continue;
      }
      const next = args[i + 1];
      if (next === undefined || /^-{2,}$/.test(next.value)) {
        pendingCall = { index: option.origIndex, script: "true" };
        i++;
        continue;
      }
      if (/^-{1,2}[^-]+/.test(next.value)) {
        pendingCall = undefined;
        i++;
        continue;
      }
      const trimmed = next.scriptValue.trim();
      pendingCall = trimmed ? { index: option.origIndex, script: trimmed } : undefined;
      i += 2;
      continue;
    }
    const next = args[i + 1]?.value;
    const hasValue = next !== undefined && !next.startsWith("-") && eq < 0;
    const hasBooleanValue =
      resolved.acceptsBoolValue &&
      (next === "true" ||
        next === "false" ||
        (resolved.acceptsNull && next === "null") ||
        (resolved.key === "color" && next === "always"));
    i += hasValue && (!resolved.isSwitch || hasBooleanValue) ? 2 : 1;
  }
  if (needsExec) return undefined;
  return pendingCall ?? { index: firstPositional ?? args[i]?.origIndex ?? tokens.length };
}

function resolveInvocation(tokens, start = 0) {
  let command = commandStart(tokens, start);
  const coproc = command.coproc;
  while (command.script === undefined && command.index >= 0) {
    const invocation = packageInvocation(tokens, command.index);
    if (!invocation) break;
    if (invocation.script !== undefined) return { ...invocation, coproc };
    command = commandStart(tokens, invocation.index);
  }
  return { ...command, coproc };
}

function shellScriptInput(args) {
  let stdin = false;
  let noexec = false;
  let commandString = false;
  const script = (arg) => {
    if (noexec) return {};
    if (commandString) return { text: arg?.scriptValue };
    return { stdin: stdin || !arg || STDIN_PATHS.has(arg.value) };
  };
  for (let index = 0; index < args.length; index++) {
    const option = args[index].value;
    if (option === "--" || option === "-") return script(args[index + 1]);
    if (!option.startsWith("-") && !option.startsWith("+")) return script(args[index]);
    if (/^[-+][a-zA-Z]*n[a-zA-Z]*$/.test(option)) noexec = option.startsWith("-");
    if (/^[-+][a-zA-Z]*o$/.test(option) && args[index + 1]?.value === "noexec") {
      noexec = option.startsWith("-");
    }
    // Bash keeps parsing options after -c until the command string or --.
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(option)) commandString = true;
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(option)) stdin = true;
    if (/^[-+][a-zA-Z]*[oO]$/.test(option) || /^(--rcfile|--init-file)$/.test(option)) index++;
  }
  return script();
}

function catCopiesStdin(args) {
  let endOfOptions = false;
  let hasFile = false;
  let hasStdin = false;
  for (const { value } of args) {
    if (value === "-" || STDIN_PATHS.has(value)) hasStdin = true;
    else if (!endOfOptions && value === "--") endOfOptions = true;
    else if (!endOfOptions && value.startsWith("-")) {
      if (value !== "--squeeze-blank" && !/^-[su]+$/.test(value)) return false;
    } else hasFile = true;
  }
  return hasStdin || !hasFile;
}

// A command substitution has its own quote boundaries inside double quotes.
function doubleQuoteEnd(text, start) {
  const specials = /\\[\s\S]|\$(?:\\\n)*\(|`|"/g;
  specials.lastIndex = start;
  for (let match; (match = specials.exec(text)) !== null; ) {
    const raw = match[0];
    if (raw === '"') return match.index;
    if (raw.startsWith("\\")) continue;
    const end = commandSubstitutionEnd(text, specials.lastIndex, raw);
    if (end === -1) return -1;
    specials.lastIndex = end + 1;
  }
  return -1;
}

// Both the boundary scan and the command scan must skip the same heredoc data.
function skipHereDoc(text, re, { delimiter, stripTabs, expand }) {
  const start = re.lastIndex;
  let closingLineStart = start;
  let bodyEnd = text.length;
  let logicalLine = "";
  while (re.lastIndex < text.length) {
    const lineStart = re.lastIndex;
    const newline = text.indexOf("\n", lineStart);
    const value = text.slice(lineStart, newline < 0 ? text.length : newline);
    re.lastIndex = newline < 0 ? text.length : newline + 1;
    const trailingEscapes = /\\+$/.exec(value)?.[0].length ?? 0;
    if (expand && newline >= 0 && trailingEscapes % 2 === 1) {
      logicalLine += value.slice(0, -1);
      continue;
    }
    logicalLine += value;
    if ((stripTabs ? logicalLine.replace(/^\t+/, "") : logicalLine) !== delimiter) {
      closingLineStart = re.lastIndex;
      logicalLine = "";
      continue;
    }
    bodyEnd = closingLineStart;
    break;
  }
  return bodyEnd;
}

const compoundEnd = new Map([
  ["case", "esac"],
  ["if", "fi"],
  ["while", "done"],
  ["until", "done"],
  ["for", "done"],
]);

function isGroupPrefix(raw, previous) {
  // Only a preceding time prefix can admit -p, and either form accepts --.
  // Bash function definitions ("function name { ...; }") and named coprocesses
  // ("coproc name { ...; }") also precede compound bodies.
  return (
    SHELL_PREFIX.test(raw) ||
    raw === "time" ||
    (raw === "-p" && previous === "time") ||
    (raw === "--" && (previous === "time" || previous === "-p")) ||
    (raw === "function" && previous !== "function") ||
    (previous === "function" && raw !== "function") ||
    (previous === "coproc" && raw !== "coproc")
  );
}

// Look ahead without moving the tokenizer, which counts physical lines.
function afterContinuations(text, index) {
  while (text.startsWith("\\\n", index)) index += 2;
  return index;
}

// Join unquoted operators and keyword fragments without changing source offsets.
function logicalWord(text, tokens, raw) {
  if (/^\d/.test(raw) && /[<>]/.test(raw)) raw = raw.replace(/\\\n/g, "");
  if (REDIR_RE.test(raw) || raw === "&" || raw === "|") {
    // Join redirects, conditionals and pipelines before tracking stdin ownership.
    while (tokens.lastIndex < text.length) {
      tokens.lastIndex = afterContinuations(text, tokens.lastIndex);
      const next = text[tokens.lastIndex];
      if (!next || !(REDIR_RE.test(raw + next) || SEP_RE.test(raw + next))) break;
      raw += next;
      tokens.lastIndex++;
    }
    return raw;
  }
  if (raw === "{" || raw === "}") {
    tokens.lastIndex = afterContinuations(text, tokens.lastIndex);
    return raw;
  }
  if (!/^[a-zA-Z-]+$/.test(raw)) return raw;
  while (text.startsWith("\\\n", tokens.lastIndex)) {
    const next = afterContinuations(text, tokens.lastIndex);
    tokens.lastIndex = next;
    const fragment = tokens.exec(text);
    if (!fragment || fragment.index !== next || !/^[a-zA-Z-]+$/.test(fragment[0])) {
      tokens.lastIndex = next;
      break;
    }
    raw += fragment[0];
  }
  return raw;
}

function commandSubstitutionEnd(text, start, opener, closing) {
  if (opener === "`") {
    const tokens = /\\[\s\S]|`/g;
    tokens.lastIndex = start;
    for (let match; (match = tokens.exec(text)) !== null; )
      if (match[0] === "`") return match.index;
    return -1;
  }
  const tokens = new RegExp(TOK_RE.source, "g");
  tokens.lastIndex = start;
  const pending = [];
  let delimiterDoc = null;
  const outerCompound = compoundEnd.has(opener);
  const endings = outerCompound ? [compoundEnd.get(opener)] : [];
  // Recognize ;;, ;& and ;;& after line joining, keeping physical offsets.
  const armEnd = /;(?:\\\n)*(?:;(?:(?:\\\n)*&)?|&)/y;
  const cases = opener === "case" ? [{ depth: 1, phase: "subject" }] : [];
  let commandPosition = true;
  let previousWord;
  let braces = opener === "{" ? 1 : 0;
  let depth = 1;
  // Only $( has consumed the first parenthesis of a possible $(( expansion.
  // For if((...)) and similar conditions the loop sees both parentheses.
  let arithmeticDepth = opener === "$(" && text[afterContinuations(text, start)] === "(" ? 1 : 0;
  for (let match; (match = tokens.exec(text)) !== null; ) {
    let raw = logicalWord(text, tokens, match[0]);
    if (raw === "\\\n") continue;
    if (raw === "\n") {
      commandPosition = true;
      previousWord = undefined;
      for (const doc of pending) skipHereDoc(text, tokens, doc);
      pending.length = 0;
      delimiterDoc = null;
      continue;
    }
    if (delimiterDoc?.started && /^\d+[<>]/.test(raw)) {
      const [, digits, operator] = /^(\d+)([<>].*)$/.exec(raw);
      delimiterDoc.delimiter += digits;
      delimiterDoc = null;
      raw = operator;
    }
    if (!arithmeticDepth && /^\d*<<-?$/.test(raw)) {
      delimiterDoc = { delimiter: "", stripTabs: raw.endsWith("-"), expand: true };
      pending.push(delimiterDoc);
      continue;
    }
    if (delimiterDoc) {
      if (/^[ \t]+$/.test(raw) && !delimiterDoc.started) continue;
      if (/^[ \t]+$/.test(raw) || SEP_RE.test(raw) || REDIR_RE.test(raw)) {
        delimiterDoc = null;
      } else {
        if (raw === '"') {
          const end = doubleQuoteEnd(text, tokens.lastIndex);
          if (end === -1) return -1;
          tokens.lastIndex = end + 1;
          raw = text.slice(match.index, tokens.lastIndex);
        }
        delimiterDoc.started = true;
        delimiterDoc.delimiter += unquoteWord(raw);
        delimiterDoc.expand &&= !/['"\\]/.test(raw);
        continue;
      }
    }
    if (/^[ \t]+$/.test(raw)) continue;
    if (raw.startsWith("#") && (match.index === start || /[\s;|&()]/.test(text[match.index - 1]))) {
      const newline = text.indexOf("\n", tokens.lastIndex);
      tokens.lastIndex = newline < 0 ? text.length : newline;
      continue;
    }
    // Only the arm body contains commands. Patterns may themselves spell
    // reserved words or braces, with an optional leading parenthesis.
    const current = cases.at(-1);
    let keyword = commandPosition && previousWord !== "function";
    if (current?.depth === depth) {
      if (current.phase === "subject") {
        current.phase = "in";
        keyword = false;
      } else if (current.phase === "in") {
        if (raw === "in") current.phase = "start";
        keyword = false;
      } else if (current.phase === "body") {
        armEnd.lastIndex = match.index;
        if (raw === ";" && armEnd.test(text)) {
          tokens.lastIndex = armEnd.lastIndex;
          current.phase = "start";
          continue;
        }
      } else if (current.phase === "start" && raw === "esac") {
        keyword = true;
      } else {
        const first = current.phase === "start";
        current.phase = "pattern";
        // Recursive tokenization still expands substitutions in a pattern,
        // but the pattern words themselves are never shell consumers.
        if (opener === "case" && cases.length === 1 && raw !== ")")
          (closing.patterns ??= new Set()).add(match.index - start);
        if (first && raw === "(") continue;
        if (raw === ")") {
          current.phase = "body";
          commandPosition = true;
          previousWord = undefined;
          continue;
        }
        keyword = false;
      }
    }
    const braceToken =
      keyword &&
      (raw === "{" || raw === "}") &&
      /^(?:$|[\s;|&()<>])/.test(text.slice(tokens.lastIndex));
    const opensCompound = keyword && compoundEnd.has(raw);
    if (opensCompound && raw === "case") cases.push({ depth, phase: "subject" });
    if (keyword && raw === "esac") cases.pop();
    let closesCompound = false;
    if (keyword && raw === endings.at(-1)) {
      closesCompound = true;
      endings.pop();
      if (outerCompound && !endings.length) {
        closing.end = tokens.lastIndex;
        return match.index;
      }
    } else if (opensCompound) {
      endings.push(compoundEnd.get(raw));
    }
    commandPosition =
      raw === "{" || raw === "}"
        ? braceToken
        : closesCompound ||
          SEP_RE.test(raw) ||
          (commandPosition && isGroupPrefix(raw, previousWord));
    previousWord = raw;
    if (raw === '"' || raw === "`") {
      const end =
        raw === '"'
          ? doubleQuoteEnd(text, tokens.lastIndex)
          : commandSubstitutionEnd(text, tokens.lastIndex, raw);
      if (end === -1) return -1;
      tokens.lastIndex = end + 1;
    } else if (braces && braceToken && raw === "{") {
      braces++;
    } else if (braces && braceToken && raw === "}") {
      if (--braces === 0) {
        closing.end = tokens.lastIndex;
        return match.index;
      }
    } else if (raw === "$(" || raw === "(") {
      depth++;
      if (!arithmeticDepth && text[afterContinuations(text, tokens.lastIndex)] === "(")
        arithmeticDepth = depth;
    } else if (raw === ")") {
      if (depth === arithmeticDepth) arithmeticDepth = 0;
      if (--depth === 0) return match.index;
    }
  }
  return -1;
}

// Quotes in expandable text are data until a substitution opens a shell.
function expandCommandSubstitutions(text, line, input) {
  // Double quotes and expanding heredocs join lines before expansion. Match the physical
  // opener so line numbers survive, consuming escaped pairs first.
  const openers = /\\[\s\S]|\$(?:\\\n)*\(|`/g;
  const segments = [];
  let from = 0;
  let remainder = "";
  for (let match; (match = openers.exec(text)) !== null; ) {
    const opener = match[0].startsWith("$") ? "$(" : match[0];
    if (opener.startsWith("\\")) continue;
    const start = openers.lastIndex;
    const end = commandSubstitutionEnd(text, start, opener);
    if (end === -1) break;
    segments.push(
      ...tokenizeSegments(
        text.slice(start, end),
        line + nl(text.slice(0, start)),
        input,
        opener === "$(" && text[afterContinuations(text, start)] === "(",
      ),
    );
    remainder += text.slice(from, match.index) + SHELL_EXPANSION;
    from = end + 1;
    openers.lastIndex = from;
  }
  return { segments, remainder: remainder + text.slice(from) };
}

function unquoteDouble(text) {
  return text.replace(/\\\n/g, "").replace(/\\(["\\$`])/g, "$1");
}

function extractSpans(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n"),
    spans = [],
    prose = [];
  let fence = null;
  lines.forEach((line, i) => {
    const m = !fence
      ? /^([ \t]*(?:>[ \t]*|(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,}(?!.*`)|~{3,})/.exec(line)
      : /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (!fence && m) {
      fence = {
        ch: m[2][0],
        len: m[2].length,
        bq: (m[1].match(/>/g) ?? []).length,
        // List markers occupy the same columns as continuation-line spaces.
        indent: m[1].replace(/^.*>[ \t]?/, "").length,
        start: i + 2,
        shell: SHELL_FENCE.test(line.slice(m[0].length).trim().split(/\s+/, 1)[0]),
        body: [],
      };
      prose.push("");
    } else if (fence && m && m[2][0] === fence.ch && m[2].length >= fence.len) {
      if (fence.shell)
        spans.push({ kind: "fenced", line: fence.start, text: fence.body.join("\n") });
      fence = null;
      prose.push("");
    } else if (fence) {
      let rest = line;
      for (let b = 0; b < fence.bq; b++) rest = rest.replace(/^[ \t]*>[ \t]?/, "");
      let offset = 0;
      while (offset < fence.indent && rest[offset] === " ") offset++;
      fence.body.push(rest.slice(offset));
      prose.push("");
    } else prose.push(line);
  });
  if (fence?.shell) spans.push({ kind: "fenced", line: fence.start, text: fence.body.join("\n") });
  const masked = prose.join("\n");
  for (const m of masked.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g)) {
    if (!/\n[ \t]*(?:>[ \t]*)*\n/.test(m[2]))
      spans.push({
        kind: "inline",
        line: nl(masked.slice(0, m.index)) + 1,
        text: m[2].replace(/\\\n|\n/g, " "),
      });
  }
  return spans;
}

function unquoteWord(raw) {
  if (raw.startsWith("$'")) {
    const escapes = {
      a: "\x07",
      b: "\b",
      e: "\x1b",
      E: "\x1b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
    };
    return (
      raw
        .slice(2, -1)
        .replace(
          /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|c[\x20-\x7e]|[?abefnrtvE\\'"])/g,
          (_, code) => {
            if (code.startsWith("c"))
              return String.fromCharCode(code[1] === "?" ? 127 : code.charCodeAt(1) & 31);
            if (/^[uU]/.test(code)) {
              const point = Number.parseInt(code.slice(1), 16);
              return point <= 0x10ffff ? String.fromCodePoint(point) : _;
            }
            if (code.startsWith("x"))
              return String.fromCharCode(Number.parseInt(code.slice(1), 16));
            if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8) % 256);
            return escapes[code] ?? code;
          },
        )
        // Bash truncates the decoded fragment at NUL before adjoining other words.
        .split("\0", 1)[0]
    );
  }
  return raw[0] === "'"
    ? raw.slice(1, -1)
    : raw[0] === '"'
      ? unquoteDouble(raw.slice(1, -1))
      : raw.replace(/\\(.)/g, "$1");
}

// The pipeline is parsed before the heredoc bodies arrive. Each shell reading
// stdin reserves an output for the next stage, even when its script is pending.
function scanShellInput(source, line, segments) {
  const pending = [source];
  for (const input of pending) {
    const output = input.output;
    if (input.text) {
      segments.push(...tokenizeSegments(input.text, input.firstLine ?? line, null, false, output));
      if (output.output && output.forwarded) pending.push(output);
    }
    for (const child of input.forwarded ?? []) {
      if (child.output) continue;
      child.output = output;
      pending.push(child);
    }
  }
}

function tokenizeSegments(
  text,
  startLine,
  inheritedInput = null,
  arithmetic = false,
  parentGroup = null,
) {
  const segs = [],
    re = new RegExp(TOK_RE.source, "g");
  const hereDocs = [];
  let arithmeticDepth = 0;
  let pipelineDrainsInput = false,
    conditionalPipeline = false,
    group = null,
    toks = [],
    line = startLine,
    cmdLine = startLine,
    join = false,
    redirectWord = null,
    redirection = null,
    hereDocOperator = null,
    delimiterDoc = null,
    hereString = null,
    // Word expansion sees the pipeline input before command-local redirects.
    expansionInput = inheritedInput,
    stdin = inheritedInput,
    stdoutRedirected = false;
  const finishRedirection = () => {
    if (!redirection) return;
    const { operator, operand } = redirection;
    redirection = null;
    const duplicate = /^(\d*)([<>])&$/.exec(operator);
    if (duplicate) {
      const descriptor = duplicate[1] || (duplicate[2] === "<" ? "0" : "1");
      if (/^\d+$/.test(operand) && Number(descriptor) === Number(operand)) return;
    }
    if (/^(?:0[<>]|<)/.test(operator)) {
      if (/^0?<$/.test(operator) && STDIN_PATHS.has(operand)) return;
      stdin = null;
    }
    if (/^(?:&>|1?>|1<)/.test(operator)) stdoutRedirected = true;
  };
  const flush = (separator) => {
    finishRedirection();
    const { index, script, coproc } = group
      ? { index: -1, script: group.text, coproc: false }
      : resolveInvocation(toks);
    let currentGroup = group;
    group = null;
    const entry = toks[index];
    const command = entry?.value.split("/").at(-1);
    const sourcing = entry?.value === "source" || entry?.value === ".";
    if (script !== undefined || command === "eval" || sourcing || SHELL_COMMAND.test(command)) {
      const args = toks.slice(index + 1);
      const input =
        script !== undefined
          ? { text: script }
          : command === "eval"
            ? { text: args.map(({ scriptValue }) => scriptValue).join(" ") }
            : sourcing
              ? { stdin: STDIN_PATHS.has(args[args[0]?.value === "--" ? 1 : 0]?.value) }
              : shellScriptInput(args);
      if (input.stdin && stdin) {
        // Cache each script once, but let alternative consumers forward its output.
        // Only an unconditional foreground pipeline commits the drain below.
        currentGroup = { drained: true, forwarded: [] };
        const sources = Array.isArray(stdin) ? new Set(stdin) : [stdin];
        for (const source of sources) {
          if (!source.output) {
            source.output = {};
            scanShellInput(source, cmdLine, segs);
          }
          currentGroup.forwarded.push(source.output);
        }
      } else if (input.text) {
        // A literal child script can drain stdin or forward it to the outer pipeline.
        currentGroup ??= {};
        segs.push(...tokenizeSegments(input.text, cmdLine, stdin, false, currentGroup));
      }
    } else if (entry && (WRANGLER_EXE.test(entry.value) || COMMAND_RUNNER.test(command))) {
      segs.push({ line: cmdLine, tokens: toks.slice(index) });
    }
    const copiesInput = command === "cat" && catCopiesStdin(toks.slice(index + 1));
    const isolatedOutput = currentGroup?.isolated || coproc;
    const output = isolatedOutput
      ? null
      : (currentGroup?.forwarded ?? (copiesInput ? stdin : null));
    // resolveInvocation has already consumed wrapper flags and their operands.
    // Their count does not affect whether the foreground cat drains stdin.
    const directCat =
      command === "cat" &&
      copiesInput &&
      (index === 0 ||
        /^[A-Za-z_]\w*\+?=/.test(toks[0]?.raw) ||
        ["command", "time", "!", "env"].includes(toks[0]?.value.split("/").at(-1)));
    // A redirect can discard output even though the stage consumed stdin.
    // Commit the drain only once the pipeline's final separator is known.
    if ((currentGroup?.drained || directCat) && stdin && stdin === inheritedInput)
      pipelineDrainsInput = true;
    if (separator === "|" || separator === "|&") {
      stdin = stdoutRedirected ? null : output;
    } else {
      // Preserve the actual source: a group-local redirect replaces inherited stdin.
      if (parentGroup && output && !stdoutRedirected) {
        (parentGroup.forwarded ??= []).push(...(Array.isArray(output) ? output : [output]));
      }
      if (
        pipelineDrainsInput &&
        !parentGroup?.conditional &&
        !conditionalPipeline &&
        separator !== "&"
      ) {
        if (parentGroup) parentGroup.drained = true;
        inheritedInput = null;
      }
      pipelineDrainsInput = false;
      // && and || govern the entire following pipeline, including its last consumer.
      conditionalPipeline = separator === "&&" || separator === "||";
      stdin = inheritedInput;
    }
    expansionInput = stdin;
    toks = [];
    hereDocOperator = delimiterDoc = null;
    hereString = null;
    redirectWord = null;
    join = false;
    stdoutRedirected = false;
  };
  const consumeHereDocs = () => {
    for (const doc of hereDocs) {
      const { expand, input } = doc;
      const start = re.lastIndex;
      const firstLine = line;
      const bodyEnd = skipHereDoc(text, re, doc);
      line += nl(text.slice(start, re.lastIndex));
      let body = text.slice(start, bodyEnd);
      if (doc.stripTabs) body = body.replace(/^\t+/gm, "");
      if (expand) {
        const { segments, remainder } = expandCommandSubstitutions(body, firstLine, input);
        segs.push(...segments);
        // An expanding heredoc removes escapes before the child shell reads it.
        body = remainder.replace(/\\(\n|[$`\\])/g, (_, escaped) =>
          escaped === "\n" ? "" : escaped,
        );
      }
      doc.text = body;
      doc.firstLine = firstLine;
      if (doc.output) scanShellInput(doc, firstLine, segs);
    }
    hereDocs.length = 0;
  };
  for (let m; (m = re.exec(text)) !== null; ) {
    let raw = logicalWord(text, re, m[0]);
    // Each removed backslash-newline pair accounts for one physical line.
    line += (re.lastIndex - m.index - raw.length) / 2;
    let substituted = false;
    // Redirect operands expand after earlier redirects. Ordinary arguments expand first.
    const input = hereString ? hereString.input : redirection ? stdin : expansionInput;
    if (raw === '"') {
      const end = doubleQuoteEnd(text, re.lastIndex);
      if (end === -1) continue;
      re.lastIndex = end + 1;
      raw = text.slice(m.index, re.lastIndex);
    } else if (raw === "$(" || raw === "`") {
      // Check the child command without ending the outer word or its redirection.
      const start = re.lastIndex;
      const end = commandSubstitutionEnd(text, start, raw);
      if (end !== -1) {
        re.lastIndex = end + 1;
        raw = text.slice(m.index, re.lastIndex);
        substituted = !hereDocOperator && !delimiterDoc;
        if (substituted)
          segs.push(
            ...tokenizeSegments(
              text.slice(start, end),
              line,
              input,
              raw.startsWith("$(") && text[afterContinuations(text, start)] === "(",
            ),
          );
      }
    }
    const pattern = parentGroup?.patterns?.has(m.index);
    if (pattern && raw[0] !== '"') {
      line += nl(raw);
      continue;
    }
    const opensArithmetic = raw === "(" && text[afterContinuations(text, re.lastIndex)] === "(";
    const functionParams =
      raw === "(" &&
      !arithmeticDepth &&
      !arithmetic &&
      !group &&
      toks.at(-1)?.raw !== "function" &&
      toks.some(({ raw }) => raw === "function") &&
      toks.every(({ raw }, i) => isGroupPrefix(raw, toks[i - 1]?.raw)) &&
      /^(?:\\\n|[ \t])*\)/.exec(text.slice(re.lastIndex));
    if (functionParams) {
      line += nl(functionParams[0]);
      re.lastIndex += functionParams[0].length;
      continue;
    }
    // Defer a compound command until its trailing redirects have selected stdin.
    if (
      !arithmeticDepth &&
      !arithmetic &&
      !group &&
      ((raw === "(" && !opensArithmetic) ||
        ((raw === "{" || compoundEnd.has(raw)) && /^[\s(<>]/.test(text.slice(re.lastIndex)))) &&
      toks.at(-1)?.raw !== "function" &&
      toks.every(({ raw }, i) => isGroupPrefix(raw, toks[i - 1]?.raw))
    ) {
      const closing = {};
      const end = commandSubstitutionEnd(text, re.lastIndex, raw, closing);
      if (end !== -1) {
        const deferredBody = toks.some(({ raw }) => raw === "function" || raw === "coproc");
        group = {
          text: text.slice(re.lastIndex, end),
          conditional: compoundEnd.has(raw) || deferredBody,
          isolated: deferredBody,
          patterns: closing.patterns,
        };
        cmdLine = line;
        line += nl(group.text);
        re.lastIndex = closing.end ?? end + 1;
        line += nl(text.slice(end, re.lastIndex));
        continue;
      }
    }
    // Shifts inside ((...)) and $((...)) do not introduce heredocs.
    if (
      raw === "(" &&
      (arithmeticDepth ||
        opensArithmetic ||
        (arithmetic && m.index === afterContinuations(text, 0)))
    )
      arithmeticDepth++;
    if (raw === ")" && arithmeticDepth) arithmeticDepth--;
    if (arithmeticDepth && REDIR_RE.test(raw)) continue;
    if (raw === "\n" || SEP_RE.test(raw)) {
      // Empty continuation lines must not reset the pipe input or its condition.
      if (
        raw !== "\n" ||
        toks.length ||
        group ||
        redirection ||
        stdin !== expansionInput ||
        hereString ||
        hereDocOperator
      )
        flush(raw);
      if (raw === "\n") {
        line++;
        consumeHereDocs();
      }
      continue;
    }
    if (raw === "\\\n") {
      line++;
      continue;
    }
    if (/^[ \t]+$/.test(raw)) {
      join = false;
      delimiterDoc = null;
      if (hereString?.started) hereString = null;
      if (redirectWord === "joined") {
        finishRedirection();
        redirectWord = null;
      }
      continue;
    }
    if (
      raw[0] === "#" &&
      !join &&
      !delimiterDoc &&
      !hereString?.started &&
      redirectWord !== "joined"
    ) {
      const end = text.indexOf("\n", re.lastIndex);
      re.lastIndex = end === -1 ? text.length : end;
      continue;
    }
    // Keep angle-bracket placeholders only for Wrangler arguments; elsewhere "<word>" is two redirects.
    if (
      PLACEHOLDER_RE.test(raw) &&
      !WRANGLER_EXE.test(toks[resolveInvocation([...toks]).index]?.value ?? "")
    ) {
      re.lastIndex = m.index + 1;
      raw = "<";
    }
    // An IO number applies only at a word boundary; digits adjoining a word belong to it.
    if (
      (join || delimiterDoc || hereString?.started || redirectWord === "joined") &&
      !PLACEHOLDER_RE.test(raw) &&
      /^\d+[<>]/.test(raw) &&
      REDIR_RE.test(raw)
    ) {
      const [, digits, operator] = /^(\d+)([<>].*)$/.exec(raw);
      if (delimiterDoc) delimiterDoc.delimiter += digits;
      else if (hereString?.started) hereString.text += digits;
      else if (redirectWord === "joined") {
        if (redirection) redirection.operand += digits;
      } else if (join && toks.length) {
        toks.at(-1).value += digits;
        toks.at(-1).raw += digits;
        toks.at(-1).scriptValue += digits;
      }
      raw = operator;
    }
    if (!PLACEHOLDER_RE.test(raw) && REDIR_RE.test(raw)) {
      // Descriptor numbers are decimal. Normalize only after counting physical lines.
      raw = raw.replace(/^0+(?=\d)/, "");
      finishRedirection();
      join = false;
      redirectWord = "awaiting";
      delimiterDoc = null;
      hereString = null;
      // Redirects apply left to right. Expansion of this body sees the preceding input.
      if (/^\d*<<-?$/.test(raw)) hereDocOperator = { raw, input: stdin };
      const previousInput = stdin;
      redirection = { operator: raw, operand: "" };
      if (/^\d*(?:<<<|<<-?)$/.test(raw)) finishRedirection();
      if (/^\d*<<<$/.test(raw)) {
        hereString = { text: "", started: false, input: previousInput };
        if (/^0?<<<$/.test(raw)) stdin = hereString;
      }
      continue;
    }
    if (
      group &&
      !join &&
      !redirectWord &&
      !delimiterDoc &&
      !hereString &&
      !hereDocOperator &&
      /^(?:then|elif|else|do)$/.test(raw)
    ) {
      flush(";");
    }
    const val = substituted ? SHELL_EXPANSION : unquoteWord(raw);
    if (hereDocOperator) {
      delimiterDoc = {
        delimiter: "",
        stripTabs: hereDocOperator.raw.endsWith("-"),
        expand: true,
        input: hereDocOperator.input,
      };
      hereDocs.push(delimiterDoc);
      if (/^0?<<-?$/.test(hereDocOperator.raw)) stdin = delimiterDoc;
      hereDocOperator = null;
    }
    if (delimiterDoc) {
      // Quote removal applies to the whole word, including adjacent fragments.
      delimiterDoc.delimiter += val;
      delimiterDoc.expand &&= !/['"\\]/.test(raw);
      line += nl(raw);
      redirectWord = null;
      continue;
    }
    let scriptValue = val;
    if (raw[0] === '"') {
      const { segments, remainder } = expandCommandSubstitutions(raw.slice(1, -1), line, input);
      segs.push(...segments);
      scriptValue = unquoteDouble(remainder);
    }
    line += nl(raw);
    if (pattern) continue;
    if (hereString) {
      hereString.text += scriptValue;
      hereString.started = true;
      redirectWord = null;
      continue;
    }
    if (redirectWord) {
      if (redirection) redirection.operand += scriptValue;
      redirectWord = "joined";
      continue;
    }
    if (join && toks.length) {
      toks.at(-1).value += val;
      toks.at(-1).raw += raw;
      toks.at(-1).scriptValue += scriptValue;
    } else {
      if (!toks.length) cmdLine = line;
      toks.push({ value: val, raw, scriptValue });
    }
    join = true;
  }
  flush();
  return segs;
}

export function checkMarkdownText(text, fileLabel) {
  const errors = [];
  let commandsChecked = 0;
  for (const span of extractSpans(text)) {
    for (const seg of tokenizeSegments(span.text, span.line)) {
      const npx = seg.tokens.findIndex((token) => /(?:^|\/)npx$/.test(token.value));
      let wi = seg.tokens.findIndex((token) => WRANGLER_EXE.test(token.value));
      if (npx > 0 && (wi < 0 || npx < wi)) wi = resolveInvocation(seg.tokens, npx).index;
      if (!WRANGLER_EXE.test(seg.tokens[wi]?.value ?? "")) continue;
      let hasEnv = false,
        badEnv = false,
        hasName = false,
        badName = false;
      const pos = [],
        rest = seg.tokens.slice(wi + 1);
      for (let i = 0; i < rest.length; i++) {
        const v = rest[i].value,
          next = rest[i + 1];
        if (!isOpt(rest[i])) {
          pos.push(v);
          continue;
        }
        if (v === "--") break;
        if (v.startsWith("--env=")) {
          const ev = v.slice(6);
          if (ev === "" || LITERAL_ENV.test(ev)) hasEnv = true;
          else badEnv = true;
        } else if (v.startsWith("-e=")) {
          if (LITERAL_ENV.test(v.slice(3))) hasEnv = true;
          else badEnv = true;
        } else if (v === "--env" || v === "-e") {
          if (next && !isOpt(next)) {
            if (next.value === "" || LITERAL_ENV.test(next.value)) hasEnv = true;
            else badEnv = true;
            i++;
          } else badEnv = true;
        } else if (v.startsWith("--name=")) {
          if (LITERAL_NAME.test(v.slice(7))) hasName = true;
          else badName = true;
        } else if (v === "--name") {
          if (next && !isOpt(next)) {
            if (LITERAL_NAME.test(next.value)) hasName = true;
            else badName = true;
            i++;
          } else badName = true;
        } else if (!v.includes("=") && VALUE_OPTIONS.has(v) && next) i++;
      }
      const match = SUBCOMMANDS.find((s) => s.parts.every((p, idx) => pos[idx] === p));
      if (
        !match ||
        (span.kind === "inline" &&
          wi === 0 &&
          seg.tokens.length === 1 + match.parts.length &&
          span.text.trim().replace(/[ \t]+/g, " ") === seg.tokens.map(({ raw }) => raw).join(" "))
      )
        continue;
      commandsChecked++;
      const envOk = hasEnv && !badEnv && !badName;
      const nameOk = match.exempt === "name" && hasName && !badName && !badEnv;
      const posOk =
        match.exempt === "positional" &&
        Boolean(pos[match.parts.length] && LITERAL_NAME.test(pos[match.parts.length])) &&
        !badEnv &&
        !badName;
      if (!envOk && !nameOk && !posOk)
        errors.push(
          `${fileLabel}:${seg.line}: \`${seg.tokens
            .slice(wi)
            .map((t) => t.raw)
            .join(" ")
            .slice(0, 140)}\` missing ${NEED[match.exempt]}`,
        );
    }
  }
  return { errors, commandsChecked };
}

export function checkWranglerGuideEnv(rootDir, explicitFiles) {
  const root = resolve(rootDir),
    docs = resolve(root, "docs"),
    errors = [];
  const files = explicitFiles
    ? explicitFiles.map((f) => {
        const abs = resolve(f),
          rel = relative(root, abs).replaceAll("\\", "/");
        return { abs, rel: rel && !rel.startsWith("../") ? rel : f.replaceAll("\\", "/") };
      })
    : existsSync(docs)
      ? globSync("**/*.md", { cwd: docs })
          .sort()
          .map((r) => ({ abs: resolve(docs, r), rel: `docs/${r.replaceAll("\\", "/")}` }))
      : [];
  let commandsChecked = 0;
  for (const f of files) {
    const r = checkMarkdownText(readFileSync(f.abs, "utf8"), f.rel);
    errors.push(...r.errors);
    commandsChecked += r.commandsChecked;
  }
  return { errors, filesChecked: files.length, commandsChecked };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2),
      files = [];
    let rootDir = fileURLToPath(new URL("../", import.meta.url));
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--root" && args[i + 1]) rootDir = args[++i];
      else if (args[i].startsWith("--root=") && args[i].length > 7) rootDir = args[i].slice(7);
      else if (args[i] === "--") {
        files.push(...args.slice(i + 1));
        break;
      } else if (args[i].startsWith("-")) throw new Error(`Unknown option: ${args[i]}`);
      else files.push(args[i]);
    }
    const r = checkWranglerGuideEnv(rootDir, files.length ? files : undefined);
    for (const e of r.errors) console.error(`wrangler-guide-env: ${e}`);
    if (r.errors.length) process.exitCode = 1;
    else
      console.log(
        `wrangler-guide-env: ok (${r.filesChecked} files, ${r.commandsChecked} commands)`,
      );
  } catch (err) {
    console.error(`wrangler-guide-env: error: ${err.message}`);
    process.exitCode = 2;
  }
}
