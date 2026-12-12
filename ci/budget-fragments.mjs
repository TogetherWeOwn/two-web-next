// Budget fragments: the Kit and served-asset ceilings live one unit per
// file under ci/budgets/kit/ and ci/budgets/bundle/, and this loader
// aggregates them into the exact plan objects the checkers always consumed.
//
// Why: the old monoliths (ci/kit-perf-budget.json, ci/bundle-budget.json)
// carried their whole decision history in one single-line $comment, so
// every feature PR that moved a ceiling rewrote the same line and
// conflicted with every merge. Now a ceiling change edits only its own
// fragment and adds one new decision file under ci/budgets/decisions/;
// see ci/budgets/README.md.
//
// Semantics are fail-closed, matching the checkers' exit-2 contract:
// a missing/empty fragment dir with no legacy file, malformed JSON, a
// fragment of the wrong shape, or the same unit defined by two fragments
// all throw, and every caller already turns a throw into "cannot
// enforce" (exit 2). A legacy monolith next to a fragment dir is
// ambiguous authority and also throws.
//
// Legacy fallback: scratch fixtures in the checker selftests still write
// a single legacy file (ci/kit-perf-budget.json / ci/bundle-budget.json)
// into a scratch root with no ci/budgets/ dir; those keep loading exactly
// as before, which is what keeps the checker selftests a proof that
// failure behaviour is unchanged. The real tree has only fragments.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KIT_BUDGET_SECTIONS } from "./bundle-inventory.mjs";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertSafeKey(relativeDir, name, key) {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    throw new Error(`${relativeDir}/${name}: unsupported budget key ${key}`);
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readFragment(root, relativeDir, name) {
  const text = readFileSync(join(root, relativeDir, name), "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${relativeDir}/${name}: ${error.message}`);
  }
}

function fragmentNames(root, relativeDir) {
  return readdirSync(join(root, relativeDir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
}

export function loadKitBudget(root) {
  const relativeDir = "ci/budgets/kit";
  if (!isDirectory(join(root, relativeDir))) {
    return JSON.parse(readFileSync(join(root, "ci/kit-perf-budget.json"), "utf8"));
  }
  if (existsSync(join(root, "ci/kit-perf-budget.json"))) {
    throw new Error(
      "both ci/budgets/kit/ fragments and legacy ci/kit-perf-budget.json exist; " +
        "remove the legacy file (ambiguous budget authority)",
    );
  }
  const names = fragmentNames(root, relativeDir);
  if (names.length === 0) throw new Error(`no budget fragments in ${relativeDir}/`);
  const budget = {};
  const definedIn = new Map();
  const define = (unit, name, assign) => {
    if (definedIn.has(unit)) {
      throw new Error(
        `duplicate budget unit ${unit} in ${relativeDir}/${name} ` +
          `(already defined in ${relativeDir}/${definedIn.get(unit)})`,
      );
    }
    definedIn.set(unit, name);
    assign();
  };
  for (const name of names) {
    const fragment = readFragment(root, relativeDir, name);
    if (!isObject(fragment)) throw new Error(`${relativeDir}/${name}: fragment must be an object`);
    let fragmentUnits = 0;
    for (const [section, value] of Object.entries(fragment)) {
      if (section.startsWith("$")) continue;
      assertSafeKey(relativeDir, name, section);
      if (!KIT_BUDGET_SECTIONS.includes(section)) {
        throw new Error(`${relativeDir}/${name}: unsupported budget section: ${section}`);
      }
      if (section === "startup") {
        fragmentUnits += 1;
        define("startup", name, () => {
          budget.startup = value;
        });
        continue;
      }
      if (!isObject(value)) {
        throw new Error(`${relativeDir}/${name}: budget section ${section} must be an object`);
      }
      const units = Object.entries(value);
      if (units.length === 0) {
        throw new Error(
          `${relativeDir}/${name}: budget section ${section} must define a budget unit`,
        );
      }
      for (const [unitKey, unitValue] of units) {
        assertSafeKey(relativeDir, name, unitKey);
        fragmentUnits += 1;
        define(`${section}.${unitKey}`, name, () => {
          if (!Object.hasOwn(budget, section)) budget[section] = {};
          budget[section][unitKey] = unitValue;
        });
      }
    }
    if (fragmentUnits !== 1) {
      throw new Error(
        `${relativeDir}/${name}: fragment must define exactly one budget unit, got ${fragmentUnits}`,
      );
    }
  }
  return budget;
}

export function loadBundleBudgets(root) {
  const relativeDir = "ci/budgets/bundle";
  if (!isDirectory(join(root, relativeDir))) {
    return JSON.parse(readFileSync(join(root, "ci/bundle-budget.json"), "utf8")).budgets;
  }
  if (existsSync(join(root, "ci/bundle-budget.json"))) {
    throw new Error(
      "both ci/budgets/bundle/ fragments and legacy ci/bundle-budget.json exist; " +
        "remove the legacy file (ambiguous budget authority)",
    );
  }
  const names = fragmentNames(root, relativeDir);
  if (names.length === 0) throw new Error(`no budget fragments in ${relativeDir}/`);
  const budgets = {};
  const definedIn = new Map();
  for (const name of names) {
    const fragment = readFragment(root, relativeDir, name);
    if (!isObject(fragment)) throw new Error(`${relativeDir}/${name}: fragment must be an object`);
    for (const key of Object.keys(fragment)) {
      if (key !== "budgets" && !key.startsWith("$")) {
        throw new Error(`${relativeDir}/${name}: fragments may only define budgets, got ${key}`);
      }
    }
    if (!isObject(fragment.budgets)) {
      throw new Error(`${relativeDir}/${name}: fragment must define a budgets object`);
    }
    if (Object.keys(fragment.budgets).length !== 1) {
      throw new Error(
        `${relativeDir}/${name}: fragment must define exactly one budgets entry, ` +
          `got ${Object.keys(fragment.budgets).length}`,
      );
    }
    for (const [entry, ceiling] of Object.entries(fragment.budgets)) {
      assertSafeKey(relativeDir, name, entry);
      if (definedIn.has(entry)) {
        throw new Error(
          `duplicate budget entry ${entry} in ${relativeDir}/${name} ` +
            `(already defined in ${relativeDir}/${definedIn.get(entry)})`,
        );
      }
      definedIn.set(entry, name);
      budgets[entry] = ceiling;
    }
  }
  return budgets;
}
