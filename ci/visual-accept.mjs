#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "./visual-accept-cli.mjs";
import {
  BoundaryError,
  CODE_DESTINATION_SYMLINK,
  MAX_DIAGNOSTIC_BYTES,
  assertRegularFile,
  collectCandidatesBounded,
  safeDestName,
  safeRelativePath,
  truncateUtf8,
  validateDestinationRoot,
} from "./visual-accept-policy.mjs";

const MAX_DESTINATIONS_SHOWN = 5;
const MAX_SOURCES_SHOWN = 5;

export const SKIP_SUPERSEDED = "superseded by reviewed actual";
export const SKIP_DUPLICATE = "byte-identical duplicate";
export const SKIP_UNCHANGED = "identical to checkout baseline";
export const STALE_COPY_CODE = "STALE_COPY_CONFLICT";

export function displayPath(root, path) {
  return safeRelativePath(resolve(root), resolve(path));
}

export function destinationName(entry, relativePath) {
  const directories = dirname(relativePath).split(sep);
  if (
    directories.includes("test-results-kit-visual") ||
    directories.includes("test-results-kit-parity") ||
    directories.includes("__screenshots-kit__")
  ) {
    return null;
  }
  if (entry.endsWith(".png") && directories.includes("__screenshots__")) {
    return basename(entry);
  }
  if (entry.endsWith("-actual.png") && directories.includes("test-results-visual")) {
    return basename(entry).replace(/-actual\.png$/, ".png");
  }
  return null;
}

export function collectCandidates(root) {
  const rootAbs = resolve(root);
  return collectCandidatesBounded(rootAbs, destinationName);
}

function distinctByBytes(sources) {
  const seen = [];
  for (const source of sources) {
    if (!seen.some((entry) => entry.bytes.equals(source.bytes))) {
      seen.push(source);
    }
  }
  return seen;
}

export function resolveDestinations(candidates) {
  const byDest = new Map();
  for (const candidate of candidates) {
    const sources = byDest.get(candidate.dest) ?? [];
    sources.push({ ...candidate, bytes: readFileSync(candidate.src) });
    byDest.set(candidate.dest, sources);
  }
  const resolved = [];
  let droppedStale = 0;
  const duplicates = [];
  const skipped = [];
  for (const dest of [...byDest.keys()].sort()) {
    const sources = [...byDest.get(dest)].sort((a, b) =>
      a.src < b.src ? -1 : a.src > b.src ? 1 : 0,
    );
    const actuals = sources.filter((source) => source.actual);
    if (actuals.length > 0) {
      droppedStale += sources.length - actuals.length;
      for (const source of sources) {
        if (!source.actual) skipped.push({ src: source.src, dest, reason: SKIP_SUPERSEDED });
      }
      const winners = distinctByBytes(actuals);
      if (winners.length > 1) {
        duplicates.push({ dest, sources: actuals.map((source) => source.src) });
      } else {
        resolved.push(winners[0]);
        for (const source of actuals) {
          if (source !== winners[0])
            skipped.push({ src: source.src, dest, reason: SKIP_DUPLICATE });
        }
      }
    } else {
      const winners = distinctByBytes(sources);
      if (winners.length > 1) {
        duplicates.push({ dest, sources: sources.map((source) => source.src) });
      } else {
        resolved.push(winners[0]);
        for (const source of sources) {
          if (source !== winners[0])
            skipped.push({ src: source.src, dest, reason: SKIP_DUPLICATE });
        }
      }
    }
  }
  return { resolved, droppedStale, duplicates, skipped };
}

export function formatCollisionDiagnostic(duplicates, root) {
  const show = (source) => (root === undefined ? safeDestName(source) : displayPath(root, source));
  const total = duplicates.reduce((sum, { sources }) => sum + sources.length, 0);
  const lines = [
    `Refusing visual baseline acceptance: ${duplicates.length} destination(s) ` +
      `have multiple sources (${total} candidate(s)); no baselines written.`,
  ];
  for (const { dest, sources } of duplicates.slice(0, MAX_DESTINATIONS_SHOWN)) {
    const shown = sources.slice(0, MAX_SOURCES_SHOWN).map(show).join(", ");
    const more =
      sources.length > MAX_SOURCES_SHOWN ? ` (+${sources.length - MAX_SOURCES_SHOWN} more)` : "";
    lines.push(`  ${safeDestName(dest)} <- ${shown}${more}`);
  }
  if (duplicates.length > MAX_DESTINATIONS_SHOWN) {
    lines.push(`  ... and ${duplicates.length - MAX_DESTINATIONS_SHOWN} more destination(s)`);
  }
  return truncateUtf8(lines.join("\n"), MAX_DIAGNOSTIC_BYTES);
}

export function preflightPlan(resolved, destDir) {
  const destAbs = resolve(destDir);
  validateDestinationRoot(destAbs);
  const writes = [];
  const unchanged = [];
  for (const candidate of resolved) {
    if (
      typeof candidate.dest !== "string" ||
      candidate.dest === "" ||
      candidate.dest === "." ||
      candidate.dest === ".." ||
      candidate.dest.includes("/") ||
      candidate.dest.includes("\\")
    ) {
      throw new BoundaryError(CODE_DESTINATION_SYMLINK, ".", "Destination escapes its root.");
    }
    const target = join(destAbs, candidate.dest);
    if (relative(destAbs, target).startsWith("..")) {
      throw new BoundaryError(CODE_DESTINATION_SYMLINK, ".", "Destination escapes its root.");
    }
    let targetStat = null;
    try {
      targetStat = lstatSync(target);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (targetStat !== null && targetStat.isSymbolicLink()) {
      const safe = safeRelativePath(destAbs, target);
      throw new BoundaryError(
        CODE_DESTINATION_SYMLINK,
        safe,
        `Destination file is a symlink: ${safe}.`,
      );
    }
    let current = null;
    if (targetStat !== null) {
      assertRegularFile(targetStat);
      current = readFileSync(target);
    }
    if (current !== null) {
      if (current.equals(candidate.bytes)) {
        unchanged.push(candidate);
        continue;
      }
      if (!candidate.actual) {
        const error = new Error(
          `Refusing stale artifact copy conflict for ${safeDestName(candidate.dest)}: checkout baseline differs; no baselines written. Review a matching actual or use a current artifact.`,
        );
        error.visualAcceptCode = STALE_COPY_CODE;
        error.dest = candidate.dest;
        throw error;
      }
    }
    writes.push({ ...candidate, target });
  }
  return { writes, unchanged };
}

export function preflightWrites(resolved, destDir) {
  return preflightPlan(resolved, destDir).writes;
}

function boundaryPlan(error, sources = 0, destinations = 0) {
  return {
    verdict: "boundary",
    sources,
    destinations,
    dropped: 0,
    writes: [],
    skipped: [],
    duplicates: [],
    conflict: null,
    boundary: { code: error.code, path: error.path ?? "." },
  };
}

export function planBaselines(artifactDir, destDir, collect = collectCandidates) {
  let candidates;
  try {
    candidates = collect(artifactDir);
  } catch (error) {
    if (error instanceof BoundaryError) return boundaryPlan(error);
    throw error;
  }
  const plan = {
    verdict: "ok",
    sources: candidates.length,
    destinations: 0,
    dropped: 0,
    writes: [],
    skipped: [],
    duplicates: [],
    conflict: null,
    boundary: null,
  };
  if (candidates.length === 0) {
    plan.verdict = "no_candidates";
    return plan;
  }
  const { resolved, droppedStale, duplicates, skipped } = resolveDestinations(candidates);
  plan.destinations = resolved.length + duplicates.length;
  plan.dropped = droppedStale;
  plan.skipped = skipped;
  if (duplicates.length > 0) {
    plan.verdict = "collision";
    plan.duplicates = duplicates;
    return plan;
  }
  try {
    const { writes, unchanged } = preflightPlan(resolved, destDir);
    plan.writes = writes;
    for (const { src, dest } of unchanged) {
      plan.skipped.push({ src, dest, reason: SKIP_UNCHANGED });
    }
  } catch (error) {
    if (error instanceof BoundaryError)
      return boundaryPlan(error, candidates.length, resolved.length);
    if (error.visualAcceptCode !== STALE_COPY_CODE) throw error;
    plan.verdict = "stale_copy_conflict";
    plan.conflict = error;
    return plan;
  }
  plan.skipped.sort((a, b) =>
    a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : a.src < b.src ? -1 : a.src > b.src ? 1 : 0,
  );
  return plan;
}

export function applyPlan(plan, destDir, write = (target, bytes) => writeFileSync(target, bytes)) {
  if (
    plan.verdict === "collision" ||
    plan.verdict === "stale_copy_conflict" ||
    plan.verdict === "boundary"
  ) {
    throw new Error(`Refusing to apply a ${plan.verdict} plan; no baselines written.`);
  }
  if (plan.writes.length > 0) mkdirSync(destDir, { recursive: true });
  for (const entry of plan.writes) write(entry.target, entry.bytes, entry);
}

export function acceptBaselines(artifactDir, destDir) {
  const plan = planBaselines(artifactDir, destDir);
  if (plan.verdict === "collision") {
    throw new Error(formatCollisionDiagnostic(plan.duplicates, artifactDir));
  }
  if (plan.verdict === "stale_copy_conflict") throw plan.conflict;
  if (plan.verdict === "boundary") {
    throw new BoundaryError(
      plan.boundary.code,
      plan.boundary.path,
      `Refusing visual baseline acceptance: ${plan.boundary.code} at ${plan.boundary.path}; no baselines written.`,
    );
  }
  applyPlan(plan, destDir);
  return { written: plan.writes.length, dropped: plan.dropped };
}

const HONO_DEST_DIR = "e2e/visual/__screenshots__";

export const HONO_ADAPTER = {
  tool: "visual-accept",
  script: "ci/visual-accept.mjs",
  destLabel: HONO_DEST_DIR,
  nothingWrittenFails: true,
  plan: (artifact) => planBaselines(artifact, HONO_DEST_DIR),
  apply: (plan) => applyPlan(plan, HONO_DEST_DIR),
  refusalMessage: (plan, root) => {
    if (plan.verdict === "collision") return formatCollisionDiagnostic(plan.duplicates, root);
    if (plan.verdict === "boundary")
      return `Refusing visual baseline acceptance: ${plan.boundary.code} at ${plan.boundary.path}; no baselines written.`;
    return plan.conflict.message;
  },
  successLines: (plan) => {
    const lines = [`accepted ${plan.writes.length} baseline(s) into ${HONO_DEST_DIR}`];
    if (plan.dropped > 0) {
      lines.push(`dropped ${plan.dropped} stale copy(ies) superseded by *-actual.png`);
    }
    return lines;
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { status, stdout, stderr } = runCli(HONO_ADAPTER, process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = status;
}
