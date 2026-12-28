#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readWranglerConfig } from "./wrangler-config.mjs";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".svelte-kit", "coverage"]);
const WRANGLER_FILE_RE = /^wrangler(?:\.[^/]+)?\.jsonc?$/;
const DEFAULT_CONFIG_CANDIDATES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

const VALUE_OPTIONS = new Set([
  "-c",
  "--config",
  "-e",
  "--env",
  "--cwd",
  "--env-file",
  "--profile",
  "--name",
  "-m",
  "--message",
  "--tag",
  "--outdir",
  "--outfile",
  "--assets",
  "--var",
  "--define",
  "--alias",
  "--jsx-factory",
  "--jsx-fragment",
  "--tsconfig",
  "--compatibility-date",
  "--compatibility-flags",
  "--compatibility-flag",
  "--secrets-file",
  "--format",
  "--triggers",
  "--schedule",
  "--schedules",
  "--routes",
  "--route",
  "--zone",
  "--zones",
  "--zone-id",
  "--zone-ids",
  "--durable-objects-code-update-mode",
  "--preview-alias",
  "--version-id",
  "--percentage",
  "--search",
  "--ip",
  "--port",
  "--header",
  "--status",
  "--method",
  "--sampling-rate",
  "-d",
  "--dispatch-namespace",
]);

const CONFIG_REQUIRED_SUBCOMMANDS = [
  ["triggers", "deploy"],
  ["versions", "upload"],
  ["deploy"],
  ["publish"],
];

const CONFIG_OR_POSITIONAL_SUBCOMMANDS = [["tail"]];

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "coproc",
]);
const CONFIG_OR_NAME_SUBCOMMANDS = [
  ["versions", "secret", "put"],
  ["versions", "secret", "delete"],
  ["versions", "secret", "bulk"],
  ["versions", "secret", "list"],
  ["versions", "deploy"],
  ["versions", "list"],
  ["versions", "view"],
  ["secret", "put"],
  ["secret", "delete"],
  ["secret", "bulk"],
  ["secret", "list"],
  ["deployments", "list"],
  ["deployments", "status"],
  ["rollback"],
  ["delete"],
];

function toPosix(path) {
  return path.replaceAll("\\", "/");
}

function walkFiles(dir, predicate, rootDir, out = []) {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const absPath = resolve(dir, entry.name);
    const relPosix = toPosix(relative(rootDir, absPath));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || relPosix === "test/fixtures") continue;
      walkFiles(absPath, predicate, rootDir, out);
    } else if (entry.isFile() && predicate(entry.name, relPosix)) {
      out.push({ absPath, relPath: relPosix });
    }
  }
  return out;
}

function classifyParsedConfig(config, allEnvNames, allWorkerNames) {
  const envKeys =
    config?.env && typeof config.env === "object" && !Array.isArray(config.env)
      ? Object.keys(config.env).sort()
      : [];
  if (envKeys.length > 0) {
    return `named environments: ${envKeys.join(", ")}`;
  }
  if (typeof config?.name === "string" && config.name.length > 0) {
    for (const envName of [...allEnvNames].sort()) {
      const candidate = `${config.name}-${envName}`;
      if (candidate !== config.name && allWorkerNames.has(candidate)) {
        return `no named env, but CLOUDFLARE_ENV=${envName} selects ${candidate}`;
      }
    }
  }
  return null;
}

export function discoverProtectedConfigs(rootDir) {
  const root = resolve(rootDir);
  const files = walkFiles(root, (name) => WRANGLER_FILE_RE.test(name), root);
  const parsedConfigs = [];
  const allEnvNames = new Set(["production"]);
  const allWorkerNames = new Set();

  for (const file of files) {
    const config = readWranglerConfig(readFileSync(file.absPath, "utf8"));
    parsedConfigs.push({ relPath: file.relPath, config });
    if (typeof config?.name === "string" && config.name.length > 0) {
      allWorkerNames.add(config.name);
    }
    const envs = config?.env && typeof config.env === "object" ? config.env : {};
    for (const [envKey, envValue] of Object.entries(envs)) {
      allEnvNames.add(envKey);
      if (envValue && typeof envValue === "object") {
        if (typeof envValue.name === "string" && envValue.name.length > 0) {
          allWorkerNames.add(envValue.name);
        } else if (typeof config?.name === "string" && config.name.length > 0) {
          allWorkerNames.add(`${config.name}-${envKey}`);
        }
      }
    }
  }

  const protectedConfigs = new Map();
  for (const { relPath, config } of parsedConfigs) {
    const reason = classifyParsedConfig(config, allEnvNames, allWorkerNames);
    if (reason) protectedConfigs.set(relPath, reason);
  }

  return { protectedConfigs, allWorkerNames, allEnvNames };
}

function getProtectedReason(relPath, configIndex, rootDir) {
  if (!relPath || relPath.includes("$")) return null;
  const normalized = posix.normalize(toPosix(relPath));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  if (posix.isAbsolute(normalized)) return null;
  if (configIndex.protectedConfigs.has(normalized)) {
    return configIndex.protectedConfigs.get(normalized);
  }
  if (!/\.jsonc?$/i.test(normalized)) return null;
  const root = resolve(rootDir);
  const absPath = resolve(root, normalized);
  const relBack = toPosix(relative(root, absPath));
  if (!relBack || relBack === ".." || relBack.startsWith("../")) return null;
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;
  const parsed = readWranglerConfig(readFileSync(absPath, "utf8"));
  return classifyParsedConfig(parsed, configIndex.allEnvNames, configIndex.allWorkerNames);
}

function stripBlockquotePrefix(line, levels) {
  let rest = line;
  for (let i = 0; i < levels; i++) {
    const match = /^[ \t]*>[ \t]?/.exec(rest);
    if (!match) break;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

function countBlockquoteLevels(prefix) {
  return (prefix.match(/>/g) ?? []).length;
}

export function extractMarkdownCodeSpans(text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const spans = [];
  let fence = null;
  let paragraphLines = [];

  function flushParagraph() {
    if (!paragraphLines.length) return;
    const joined = paragraphLines.map((entry) => entry.text).join("\n");
    const lineStarts = [];
    let offset = 0;
    for (const entry of paragraphLines) {
      lineStarts.push({ offset, line: entry.line });
      offset += entry.text.length + 1;
    }
    const lineAt = (index) => {
      let current = lineStarts[0].line;
      for (const entry of lineStarts) {
        if (entry.offset <= index) current = entry.line;
        else break;
      }
      return current;
    };

    let pos = 0;
    while (pos < joined.length) {
      if (joined[pos] !== "`") {
        pos++;
        continue;
      }
      let runEnd = pos;
      while (runEnd < joined.length && joined[runEnd] === "`") runEnd++;
      const runLen = runEnd - pos;
      let search = runEnd;
      let closePos = -1;
      while (search < joined.length) {
        if (joined[search] !== "`") {
          search++;
          continue;
        }
        let closeEnd = search;
        while (closeEnd < joined.length && joined[closeEnd] === "`") closeEnd++;
        if (closeEnd - search === runLen) {
          closePos = search;
          break;
        }
        search = closeEnd;
      }
      if (closePos !== -1) {
        spans.push({
          kind: "inline",
          line: lineAt(pos),
          text: joined.slice(runEnd, closePos),
        });
        pos = closePos + runLen;
      } else {
        pos = runEnd;
      }
    }
    paragraphLines = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (!fence) {
      const openMatch = /^([ \t]*(?:>[ \t]*)*)(`{3,}(?!.*`)|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const [, prefix, marker] = openMatch;
        flushParagraph();
        fence = {
          char: marker[0],
          len: marker.length,
          bqLevels: countBlockquoteLevels(prefix),
          startLine: lineNo + 1,
          body: [],
        };
        continue;
      }
      if (/^[ \t]*(?:>[ \t]*)*$/.test(line)) {
        flushParagraph();
      } else {
        paragraphLines.push({ line: lineNo, text: line });
      }
      continue;
    }

    const closeMatch = /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (closeMatch && closeMatch[2][0] === fence.char && closeMatch[2].length >= fence.len) {
      spans.push({
        kind: "fenced",
        line: fence.startLine,
        text: fence.body.join("\n"),
      });
      fence = null;
      continue;
    }

    fence.body.push(fence.bqLevels > 0 ? stripBlockquotePrefix(line, fence.bqLevels) : line);
  }

  if (fence) {
    spans.push({
      kind: "fenced",
      line: fence.startLine,
      text: fence.body.join("\n"),
    });
  } else {
    flushParagraph();
  }
  return spans;
}

function findMatchingParen(input, openIndex) {
  let depth = 1;
  let quote = null;
  let i = openIndex + 1;
  while (i < input.length) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        const nestedEnd = findMatchingParen(input, i + 1);
        if (nestedEnd === -1) return -1;
        i = nestedEnd + 1;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findClosingBacktick(input, startIndex) {
  let i = startIndex;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i;
    i++;
  }
  return -1;
}

function isRedirectionPrefix(token) {
  return !token.quoted && /^\d*$/.test(token.raw);
}

function stripRedirections(tokens) {
  const result = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.redir) {
      if (!tok.redirSelfContained && i + 1 < tokens.length) i++;
      continue;
    }
    result.push(tok);
  }
  return result;
}

function formatSnippet(tokens) {
  const raw = tokens
    .map((tok) => tok.raw)
    .join(" ")
    .trim();
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

function applyRelativeDir(baseDir, nextDir) {
  if (!nextDir || nextDir.startsWith("/") || nextDir.startsWith("~") || nextDir.includes("$")) {
    return null;
  }
  return posix.normalize(posix.join(baseDir, toPosix(nextDir)));
}

function updateDirState(tokens, state) {
  let i = 0;
  while (i < tokens.length && !tokens[i].quoted && SHELL_KEYWORDS.has(tokens[i].value)) {
    i++;
  }
  const cmd = tokens[i];
  if (!cmd || cmd.quoted) return;
  if (cmd.value === "cd") {
    let j = i + 1;
    while (j < tokens.length && !tokens[j].quoted && /^(-L|-P|-e|--)$/.test(tokens[j].value)) {
      const stop = tokens[j].value === "--";
      j++;
      if (stop) break;
    }
    const target = tokens[j]?.value;
    if (!target) {
      state.prevCwd = state.cwd;
      state.cwd = ".";
      return;
    }
    if (target === "-") {
      const next = state.prevCwd;
      state.prevCwd = state.cwd;
      state.cwd = next;
      return;
    }
    const resolved = applyRelativeDir(state.cwd, target);
    if (resolved !== null) {
      state.prevCwd = state.cwd;
      state.cwd = resolved;
    }
    return;
  }
  if (cmd.value === "pushd") {
    let j = i + 1;
    while (j < tokens.length && !tokens[j].quoted && /^(-n|--)$/.test(tokens[j].value)) {
      const stop = tokens[j].value === "--";
      j++;
      if (stop) break;
    }
    const target = tokens[j]?.value;
    const resolved = target ? applyRelativeDir(state.cwd, target) : null;
    if (resolved !== null) {
      state.dirStack.push(state.cwd);
      state.prevCwd = state.cwd;
      state.cwd = resolved;
    }
    return;
  }
  if (cmd.value === "popd" && state.dirStack.length > 0) {
    state.prevCwd = state.cwd;
    state.cwd = state.dirStack.pop();
  }
}

export function splitShellCommands(text, startLine = 1, kind = "fenced", initialCwd = ".") {
  let input = text.replace(/\r\n?/g, "\n");
  if (kind === "inline") {
    input = input.replace(/\\\n/g, " ").replace(/\n/g, " ");
  }

  const commands = [];
  const dirState = { cwd: initialCwd, prevCwd: initialCwd, dirStack: [] };
  const subshellStack = [];
  let tokens = [];
  let cmdLine = null;
  let line = startLine;
  let i = 0;

  let hasToken = false;
  let value = "";
  let raw = "";
  let quoted = false;
  let tokenStartLine = line;
  let pendingRedir = false;
  let pendingRedirSelfContained = false;

  function beginToken() {
    if (!hasToken) {
      hasToken = true;
      tokenStartLine = line;
      if (cmdLine === null) cmdLine = line;
    }
  }

  function flushToken() {
    if (!hasToken) return;
    tokens.push({
      value,
      raw,
      quoted,
      redir: pendingRedir,
      redirSelfContained: pendingRedirSelfContained,
    });
    hasToken = false;
    value = "";
    raw = "";
    quoted = false;
    pendingRedir = false;
    pendingRedirSelfContained = false;
  }

  function flushCommand() {
    flushToken();
    const cleaned = stripRedirections(tokens);
    if (cleaned.length > 0) {
      const normalizedTokens = cleaned.map(({ value: v, raw: r, quoted: q }) => ({
        value: v,
        raw: r,
        quoted: q,
      }));
      commands.push({
        line: cmdLine ?? tokenStartLine,
        tokens: normalizedTokens,
        snippet: formatSnippet(cleaned),
        cwd: dirState.cwd,
      });
      updateDirState(normalizedTokens, dirState);
    }
    tokens = [];
    cmdLine = null;
  }

  function parseSubstitution(inner, subLine) {
    commands.push(...splitShellCommands(inner, subLine, kind, dirState.cwd));
  }

  while (i < input.length) {
    const ch = input[i];

    if (ch === "\n") {
      flushCommand();
      line++;
      i++;
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      i++;
      continue;
    }

    if (ch === "#" && !hasToken) {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }

    if (ch === "\\") {
      if (input[i + 1] === "\n") {
        line++;
        i += 2;
        flushToken();
        continue;
      }
      beginToken();
      if (i + 1 < input.length) {
        value += input[i + 1];
        raw += ch + input[i + 1];
        i += 2;
      } else {
        value += ch;
        raw += ch;
        i++;
      }
      continue;
    }

    if (ch === "'") {
      beginToken();
      quoted = true;
      raw += ch;
      i++;
      while (i < input.length && input[i] !== "'") {
        if (input[i] === "\n") line++;
        value += input[i];
        raw += input[i];
        i++;
      }
      if (i < input.length) {
        raw += "'";
        i++;
      }
      continue;
    }

    if (ch === '"') {
      beginToken();
      quoted = true;
      raw += ch;
      i++;
      while (i < input.length && input[i] !== '"') {
        const innerCh = input[i];
        if (innerCh === "\\") {
          const next = input[i + 1];
          if (next === "\n") {
            line++;
            raw += "\\\n";
            i += 2;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            value += next;
            raw += innerCh + next;
            i += 2;
            continue;
          }
          value += innerCh;
          raw += innerCh;
          i++;
          continue;
        }
        if (innerCh === "$" && input[i + 1] === "(") {
          const endIdx = findMatchingParen(input, i + 1);
          if (endIdx !== -1) {
            const inner = input.slice(i + 2, endIdx);
            parseSubstitution(inner, line);
            const slice = input.slice(i, endIdx + 1);
            value += slice;
            raw += slice;
            line += (slice.match(/\n/g) ?? []).length;
            i = endIdx + 1;
            continue;
          }
        }
        if (innerCh === "`") {
          const endIdx = findClosingBacktick(input, i + 1);
          if (endIdx !== -1) {
            const inner = input.slice(i + 1, endIdx);
            parseSubstitution(inner, line);
            const slice = input.slice(i, endIdx + 1);
            value += slice;
            raw += slice;
            line += (slice.match(/\n/g) ?? []).length;
            i = endIdx + 1;
            continue;
          }
        }
        if (innerCh === "\n") line++;
        value += innerCh;
        raw += innerCh;
        i++;
      }
      if (i < input.length) {
        raw += '"';
        i++;
      }
      continue;
    }

    if (ch === "$" && input[i + 1] === "(") {
      const endIdx = findMatchingParen(input, i + 1);
      if (endIdx !== -1) {
        beginToken();
        const inner = input.slice(i + 2, endIdx);
        parseSubstitution(inner, line);
        const slice = input.slice(i, endIdx + 1);
        value += slice;
        raw += slice;
        line += (slice.match(/\n/g) ?? []).length;
        i = endIdx + 1;
        continue;
      }
    }

    if (ch === "`") {
      const endIdx = findClosingBacktick(input, i + 1);
      if (endIdx !== -1) {
        beginToken();
        const inner = input.slice(i + 1, endIdx);
        parseSubstitution(inner, line);
        const slice = input.slice(i, endIdx + 1);
        value += slice;
        raw += slice;
        line += (slice.match(/\n/g) ?? []).length;
        i = endIdx + 1;
        continue;
      }
    }

    if (ch === "<" && !hasToken) {
      const placeholder = /^<[^<>\n'"`;|&()]+>(?=$|[\s;|&(){}])/.exec(input.slice(i));
      if (placeholder) {
        beginToken();
        value += placeholder[0];
        raw += placeholder[0];
        i += placeholder[0].length;
        continue;
      }
    }

    if (ch === "<" || ch === ">") {
      let op = ch;
      if (input[i + 1] === ch) {
        op = ch + ch;
        if (ch === "<" && input[i + 2] === "<") op = "<<<";
      } else if (input[i + 1] === "&" || (ch === ">" && input[i + 1] === "|")) {
        op = ch + input[i + 1];
      } else if (ch === "<" && input[i + 1] === ">") {
        op = "<>";
      }

      if (hasToken && isRedirectionPrefix({ raw, quoted })) {
        pendingRedir = true;
        value += op;
        raw += op;
      } else {
        flushToken();
        beginToken();
        pendingRedir = true;
        value = op;
        raw = op;
      }
      i += op.length;

      if (op.endsWith("&")) {
        while (i < input.length && /[\d-]/.test(input[i])) {
          value += input[i];
          raw += input[i];
          i++;
        }
        pendingRedirSelfContained = true;
      }
      flushToken();
      continue;
    }

    if (ch === "&" && input[i + 1] === ">" && !hasToken) {
      const op = input[i + 2] === ">" ? "&>>" : "&>";
      beginToken();
      pendingRedir = true;
      value = op;
      raw = op;
      i += op.length;
      flushToken();
      continue;
    }

    if (
      ch === ";" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "|" ||
      ch === "&"
    ) {
      flushCommand();
      if (ch === "(") {
        subshellStack.push({
          cwd: dirState.cwd,
          prevCwd: dirState.prevCwd,
          dirStack: [...dirState.dirStack],
        });
      } else if (ch === ")" && subshellStack.length > 0) {
        const saved = subshellStack.pop();
        dirState.cwd = saved.cwd;
        dirState.prevCwd = saved.prevCwd;
        dirState.dirStack = saved.dirStack;
      }
      if (
        (ch === "&" && input[i + 1] === "&") ||
        (ch === "|" && (input[i + 1] === "|" || input[i + 1] === "&"))
      ) {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    beginToken();
    value += ch;
    raw += ch;
    i++;
  }

  flushCommand();
  return commands;
}

function startsQuotedOrEscaped(token) {
  return /^['"\\]/.test(token.raw);
}

function isOptionToken(token) {
  return !startsQuotedOrEscaped(token) && token.value.startsWith("-");
}

function isEnvAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token.raw);
}

function isWranglerExecutable(value) {
  const base = value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value;
  return base === "wrangler" || /^wrangler@[^\s]+$/.test(base);
}

function consumePackageManagerFlags(tokens, startIndex, valueFlags, dirFlags, prefixCwds) {
  let i = startIndex;
  while (i < tokens.length && isOptionToken(tokens[i])) {
    const flag = tokens[i].value;
    i++;
    if (flag === "--") break;
    const eqIdx = flag.indexOf("=");
    if (eqIdx !== -1) {
      const name = flag.slice(0, eqIdx);
      if (dirFlags.has(name)) {
        prefixCwds.push(flag.slice(eqIdx + 1));
      }
      continue;
    }
    if (dirFlags.has(flag) && i < tokens.length) {
      prefixCwds.push(tokens[i].value);
      i++;
      continue;
    }
    if (valueFlags.has(flag) && i < tokens.length) {
      i++;
    }
  }
  return i;
}

function stripPrefixes(tokens) {
  let i = 0;
  let hasRunnerPrefix = false;
  const prefixCwds = [];

  while (i < tokens.length) {
    const tok = tokens[i];
    if (startsQuotedOrEscaped(tok)) break;
    if (isEnvAssignment(tok)) {
      hasRunnerPrefix = true;
      i++;
      continue;
    }
    if (tok.quoted) break;
    const v = tok.value;

    if (SHELL_KEYWORDS.has(v)) {
      hasRunnerPrefix = true;
      i++;
      continue;
    }
    if (v === "nohup") {
      hasRunnerPrefix = true;
      i++;
      continue;
    }
    if (v === "time") {
      hasRunnerPrefix = true;
      i++;
      while (
        i < tokens.length &&
        !tokens[i].quoted &&
        (tokens[i].value === "-p" || tokens[i].value === "--")
      ) {
        const stop = tokens[i].value === "--";
        i++;
        if (stop) break;
      }
      continue;
    }
    if (v === "command") {
      hasRunnerPrefix = true;
      i++;
      while (i < tokens.length && !tokens[i].quoted && /^(-p|-v|-V|--)$/.test(tokens[i].value)) {
        const stop = tokens[i].value === "--";
        i++;
        if (stop) break;
      }
      continue;
    }
    if (v === "exec") {
      hasRunnerPrefix = true;
      i++;
      while (i < tokens.length && !tokens[i].quoted && tokens[i].value.startsWith("-")) {
        const flag = tokens[i].value;
        i++;
        if (flag === "--") break;
        if (flag === "-a" && i < tokens.length) i++;
      }
      continue;
    }
    if (v === "env") {
      hasRunnerPrefix = true;
      i++;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (!arg.quoted && arg.value === "--") {
          i++;
          break;
        }
        if (isEnvAssignment(arg)) {
          i++;
          continue;
        }
        if (isOptionToken(arg)) {
          const flag = arg.value;
          i++;
          if (flag.startsWith("--chdir=")) {
            prefixCwds.push(flag.slice("--chdir=".length));
            continue;
          }
          if ((flag === "-C" || flag === "--chdir") && i < tokens.length) {
            prefixCwds.push(tokens[i].value);
            i++;
            continue;
          }
          if (
            (flag === "-u" || flag === "-S" || flag === "--unset" || flag === "--split-string") &&
            i < tokens.length
          ) {
            i++;
          }
          continue;
        }
        break;
      }
      continue;
    }
    if (v === "nice") {
      hasRunnerPrefix = true;
      i++;
      while (i < tokens.length && !tokens[i].quoted && tokens[i].value.startsWith("-")) {
        const flag = tokens[i].value;
        i++;
        if (flag === "--") break;
        if ((flag === "-n" || flag === "--adjustment") && i < tokens.length) i++;
      }
      continue;
    }
    if (v === "timeout") {
      hasRunnerPrefix = true;
      i++;
      while (i < tokens.length && !tokens[i].quoted && tokens[i].value.startsWith("-")) {
        const flag = tokens[i].value;
        i++;
        if (flag === "--") break;
        if (
          (flag === "-s" || flag === "-k" || flag === "--signal" || flag === "--kill-after") &&
          i < tokens.length
        ) {
          i++;
        }
      }
      if (i < tokens.length) i++;
      continue;
    }
    if (v === "npx" || v === "bunx") {
      hasRunnerPrefix = true;
      i = consumePackageManagerFlags(
        tokens,
        i + 1,
        new Set(["-p", "--package", "-c", "--call"]),
        new Set(),
        prefixCwds,
      );
      continue;
    }
    if (v === "npm") {
      let j = consumePackageManagerFlags(
        tokens,
        i + 1,
        new Set(["--prefix", "-C", "-p", "--package"]),
        new Set(),
        [],
      );
      if (
        tokens[j] &&
        !tokens[j].quoted &&
        (tokens[j].value === "exec" || tokens[j].value === "x")
      ) {
        hasRunnerPrefix = true;
        i = consumePackageManagerFlags(
          tokens,
          j + 1,
          new Set(["--prefix", "-C", "-p", "--package"]),
          new Set(),
          prefixCwds,
        );
        continue;
      }
      break;
    }
    if (v === "pnpm") {
      hasRunnerPrefix = true;
      const dirFlags = new Set(["-C", "--dir"]);
      const valueFlags = new Set(["--filter", "-F", "--package"]);
      i = consumePackageManagerFlags(tokens, i + 1, valueFlags, dirFlags, prefixCwds);
      if (
        tokens[i] &&
        !tokens[i].quoted &&
        (tokens[i].value === "exec" || tokens[i].value === "dlx")
      ) {
        i = consumePackageManagerFlags(tokens, i + 1, valueFlags, dirFlags, prefixCwds);
      }
      continue;
    }
    if (v === "yarn") {
      hasRunnerPrefix = true;
      const dirFlags = new Set(["--cwd"]);
      const valueFlags = new Set();
      i = consumePackageManagerFlags(tokens, i + 1, valueFlags, dirFlags, prefixCwds);
      if (
        tokens[i] &&
        !tokens[i].quoted &&
        (tokens[i].value === "exec" || tokens[i].value === "dlx")
      ) {
        i = consumePackageManagerFlags(tokens, i + 1, valueFlags, dirFlags, prefixCwds);
      }
      continue;
    }
    break;
  }

  return { tokens: tokens.slice(i), hasRunnerPrefix, prefixCwds };
}

function parseWranglerOptions(tokens) {
  let hasEnv = false;
  let hasName = false;
  let hasDryRun = false;
  let hasHelp = false;
  let hasVersion = false;
  let configArg = null;
  let cwdArg = null;
  let optionCount = 0;
  const positionals = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!isOptionToken(tok)) {
      positionals.push(tok.value);
      continue;
    }
    const v = tok.value;
    if (!tok.quoted && v === "--") break;

    if (v === "--dry-run=true") {
      hasDryRun = true;
      optionCount++;
      continue;
    }
    if (v.startsWith("--dry-run=") || v === "--no-dry-run") {
      hasDryRun = false;
      optionCount++;
      continue;
    }
    if (v === "--dry-run") {
      optionCount++;
      const next = tokens[i + 1];
      if (next && !isOptionToken(next) && (next.value === "false" || next.value === "true")) {
        hasDryRun = next.value === "true";
        i++;
      } else {
        hasDryRun = true;
      }
      continue;
    }
    if (v === "--help=true") {
      hasHelp = true;
      optionCount++;
      continue;
    }
    if (v.startsWith("--help=") || v === "--no-help") {
      hasHelp = false;
      optionCount++;
      continue;
    }
    if (v === "--help" || v === "-h") {
      optionCount++;
      const next = tokens[i + 1];
      if (next && !isOptionToken(next) && (next.value === "false" || next.value === "true")) {
        hasHelp = next.value === "true";
        i++;
      } else {
        hasHelp = true;
      }
      continue;
    }
    if (v === "--version=true") {
      hasVersion = true;
      optionCount++;
      continue;
    }
    if (v.startsWith("--version=") || v === "--no-version") {
      hasVersion = false;
      optionCount++;
      continue;
    }
    if (v === "--version" || v === "-v") {
      optionCount++;
      const next = tokens[i + 1];
      if (next && !isOptionToken(next) && (next.value === "false" || next.value === "true")) {
        hasVersion = next.value === "true";
        i++;
      } else {
        hasVersion = true;
      }
      continue;
    }
    if (v.startsWith("--env=")) {
      hasEnv = true;
      optionCount++;
      continue;
    }
    if (v.startsWith("-e=")) {
      if (v.slice("-e=".length).length > 0) {
        hasEnv = true;
      }
      optionCount++;
      continue;
    }
    if (v === "--env" || v === "-e") {
      optionCount++;
      const next = tokens[i + 1];
      if (next && !isOptionToken(next)) {
        hasEnv = true;
        i++;
      }
      continue;
    }
    if (v.startsWith("--config=")) {
      configArg = v.slice("--config=".length);
      optionCount++;
      continue;
    }
    if (v.startsWith("-c=")) {
      configArg = v.slice("-c=".length);
      optionCount++;
      continue;
    }
    if (v === "--config" || v === "-c") {
      optionCount++;
      if (i + 1 < tokens.length) {
        configArg = tokens[i + 1].value;
        i++;
      }
      continue;
    }
    if (v.startsWith("--cwd=")) {
      cwdArg = v.slice("--cwd=".length);
      optionCount++;
      continue;
    }
    if (v === "--cwd") {
      optionCount++;
      if (i + 1 < tokens.length) {
        cwdArg = tokens[i + 1].value;
        i++;
      }
      continue;
    }
    if (v.startsWith("--name=")) {
      hasName = true;
      optionCount++;
      continue;
    }
    if (v === "--name") {
      optionCount++;
      const next = tokens[i + 1];
      if (next && !isOptionToken(next)) {
        hasName = true;
        i++;
      }
      continue;
    }
    optionCount++;
    const eqIdx = v.indexOf("=");
    if (eqIdx === -1 && VALUE_OPTIONS.has(v) && i + 1 < tokens.length) {
      i++;
    }
  }

  return {
    hasEnv,
    hasName,
    hasDryRun,
    hasHelpOrVersion: hasHelp || hasVersion,
    configArg,
    cwdArg,
    optionCount,
    positionals,
  };
}

function matchSubcommand(positionals, table) {
  for (const parts of table) {
    if (positionals.length < parts.length) continue;
    let matches = true;
    for (let i = 0; i < parts.length; i++) {
      if (positionals[i] !== parts[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return parts;
  }
  return null;
}

function computeBaseDir(commandCwd, prefixCwds, cwdArg) {
  let baseDir = commandCwd ?? ".";
  for (const part of prefixCwds) {
    const next = applyRelativeDir(baseDir, part);
    if (next !== null) baseDir = next;
  }
  if (cwdArg) {
    const next = applyRelativeDir(baseDir, cwdArg);
    if (next !== null) baseDir = next;
  }
  return baseDir;
}

function resolveTargetConfig(configArg, baseDir, configIndex, rootDir) {
  if (configArg) {
    return posix.normalize(posix.join(baseDir, toPosix(configArg)));
  }
  if (baseDir === ".." || baseDir.startsWith("../")) {
    return null;
  }
  const root = resolve(rootDir);
  let dir = baseDir;
  while (true) {
    for (const candidate of DEFAULT_CONFIG_CANDIDATES) {
      const joined = posix.normalize(posix.join(dir, candidate));
      if (configIndex.protectedConfigs.has(joined)) return joined;
      const absPath = resolve(root, joined);
      const relBack = toPosix(relative(root, absPath));
      if (
        relBack &&
        relBack !== ".." &&
        !relBack.startsWith("../") &&
        existsSync(absPath) &&
        statSync(absPath).isFile()
      ) {
        return joined;
      }
    }
    if (dir === ".") break;
    dir = posix.dirname(dir);
  }
  return "wrangler.jsonc";
}

export function checkMarkdownText(text, fileLabel, configIndex, rootDir) {
  const spans = extractMarkdownCodeSpans(text);
  const errors = [];
  let commandsChecked = 0;

  for (const span of spans) {
    const commands = splitShellCommands(span.text, span.line, span.kind);
    for (const cmd of commands) {
      const first = cmd.tokens[0];
      if (!first) continue;

      if (
        span.kind === "inline" &&
        isOptionToken(first) &&
        (first.value === "--config" ||
          first.value === "-c" ||
          first.value.startsWith("--config=") ||
          first.value.startsWith("-c="))
      ) {
        const parsed = parseWranglerOptions(cmd.tokens);
        if (!parsed.configArg || parsed.hasDryRun || parsed.hasHelpOrVersion) continue;
        const baseDir = computeBaseDir(cmd.cwd, [], parsed.cwdArg);
        const target = resolveTargetConfig(parsed.configArg, baseDir, configIndex, rootDir);
        const reason = target ? getProtectedReason(target, configIndex, rootDir) : null;
        if (reason) {
          commandsChecked++;
          if (!parsed.hasEnv) {
            errors.push(
              `${fileLabel}:${cmd.line}: \`${cmd.snippet}\` targets ${target} (${reason}) without --env/-e`,
            );
          }
        }
        continue;
      }

      const { tokens: stripped, hasRunnerPrefix, prefixCwds } = stripPrefixes(cmd.tokens);
      const exe = stripped[0];
      if (!exe || exe.quoted) continue;
      if (!isWranglerExecutable(exe.value)) continue;

      const parsed = parseWranglerOptions(stripped.slice(1));
      if (parsed.hasDryRun || parsed.hasHelpOrVersion) continue;

      const configRequired = matchSubcommand(parsed.positionals, CONFIG_REQUIRED_SUBCOMMANDS);
      const configOrName = configRequired
        ? null
        : matchSubcommand(parsed.positionals, CONFIG_OR_NAME_SUBCOMMANDS);
      const configOrPositional =
        configRequired || configOrName
          ? null
          : matchSubcommand(parsed.positionals, CONFIG_OR_POSITIONAL_SUBCOMMANDS);
      const matched = configRequired ?? configOrName ?? configOrPositional;
      if (!matched) continue;

      const extraPositionals = parsed.positionals.length - matched.length;
      const isQualified = hasRunnerPrefix || exe.value.includes("/") || exe.value.includes("@");
      if (span.kind === "inline" && extraPositionals === 0 && parsed.optionCount === 0) {
        if (!isQualified || matched[0] === "rollback") continue;
      }

      if (configOrName && !parsed.configArg && parsed.hasName) continue;
      if (configOrPositional && !parsed.configArg && extraPositionals > 0) continue;

      const baseDir = computeBaseDir(cmd.cwd, prefixCwds, parsed.cwdArg);
      const target = resolveTargetConfig(parsed.configArg, baseDir, configIndex, rootDir);
      const reason = target ? getProtectedReason(target, configIndex, rootDir) : null;
      if (!reason) continue;

      commandsChecked++;
      if (!parsed.hasEnv) {
        errors.push(
          `${fileLabel}:${cmd.line}: \`${cmd.snippet}\` targets ${target} (${reason}) without --env/-e`,
        );
      }
    }
  }

  return { errors, commandsChecked };
}

export function checkWranglerGuideEnv(rootDir, explicitFiles) {
  const root = resolve(rootDir);
  const configIndex = discoverProtectedConfigs(root);
  const files = explicitFiles
    ? explicitFiles.map((filePath) => {
        const absPath = resolve(filePath);
        const rel = toPosix(relative(root, absPath));
        return {
          absPath,
          relPath: rel && !rel.startsWith("../") ? rel : toPosix(filePath),
        };
      })
    : walkFiles(resolve(root, "docs"), (name) => name.endsWith(".md"), root);

  const errors = [];
  let commandsChecked = 0;
  for (const file of files) {
    const text = readFileSync(file.absPath, "utf8");
    const result = checkMarkdownText(text, file.relPath, configIndex, root);
    errors.push(...result.errors);
    commandsChecked += result.commandsChecked;
  }

  return {
    errors,
    filesChecked: files.length,
    commandsChecked,
    protectedConfigs: [...configIndex.protectedConfigs.keys()].sort(),
  };
}

function parseCliArgs(argv) {
  let rootDir = null;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Missing value for --root");
      }
      rootDir = argv[++i];
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) throw new Error("Missing value for --root");
      rootDir = value;
    } else if (arg === "--") {
      files.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      files.push(arg);
    }
  }
  return {
    rootDir: rootDir ?? fileURLToPath(new URL("../", import.meta.url)),
    files: files.length ? files : undefined,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { rootDir, files } = parseCliArgs(process.argv.slice(2));
    const result = checkWranglerGuideEnv(rootDir, files);
    if (result.errors.length) {
      for (const error of result.errors) {
        console.error(`wrangler-guide-env: ${error}`);
      }
      process.exitCode = 1;
    } else {
      console.log(
        `wrangler-guide-env: ok (${result.filesChecked} files, ${result.commandsChecked} commands, ${result.protectedConfigs.length} protected configs)`,
      );
    }
  } catch (error) {
    console.error(`wrangler-guide-env: error: ${error.message}`);
    process.exitCode = 2;
  }
}
