#!/usr/bin/env node
// A per-test limit is a numeric literal that Vitest reads as a timeout: the
// third argument, or a direct `{ timeout: N }` option in the second, of a
// test or suite API. Those are it, test, describe or suite (a suite limit
// binds every test inside it), their chains (.each, .for, .skipIf, .runIf,
// .skip, .only, .concurrent, ...), and aliases of those. Aliases are followed
// through bindings, destructuring, member reads, object and array literals,
// vitest imports and namespaces including `await import("vitest")`, and
// fixtures and namespaces re-exported by a relative module; not through
// function returns, parameters, classes, `.call`/`.apply` or reflection.
// `vi.setConfig({ testTimeout: N })` under any alias counts too, since it
// binds every later test in a file, as does a literal 0: Vitest reads 0 as
// "no limit", which also overrides the default hang detector.
import {
  globSync,
  readFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { builtinModules } from "node:module";
import { join, resolve, dirname, normalize, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { isFunction, isModuleSpecifier, isNodesEquivalent } from "@babel/types";
import traverse from "@babel/traverse";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER_REL = "docs/ci-load-sensitive-tests.md";
const WORKERS_HELPER = "test/helpers/cloudflare-workers.ts";
const KIT_PACKAGE = "web/node_modules/@sveltejs/kit";
const DEFAULT_TIMEOUT_MS = 30_000;
// Vitest exports that take a per-test limit, and the `vi` utility (also
// exported as `vitest`) whose setConfig() can lower it.
const TEST_API = new Set(["it", "test", "describe", "suite"]);
const VI_API = new Set(["vi", "vitest"]);
const API_GLOBALS = new Set([...TEST_API, ...VI_API]);
const GLOBAL_OBJECTS = new Set(["global", "globalThis"]);
const SET_CONFIG = "vi.setConfig";
const CALL = new Set(["CallExpression", "OptionalCallExpression"]);
const CODE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CONFIG_GLOBS = ["vitest.config", "vitest.*.config", "vite.config"].map(
  (name) => `**/${name}.{ts,mts,cts,js,mjs,cjs}`,
);
const SKIP_DIR = /(^|\/)(node_modules|\.[^/]+)$/;

function syntax(source, file = "") {
  const plugins = /x$/.test(file) ? ["typescript", "jsx"] : ["typescript"];
  return parse(source, { sourceType: "module", plugins });
}

function visit(node, callback) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") callback(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, callback);
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      visit(value, callback);
    }
  }
}

function visitWithParent(node, callback, parent = null) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") callback(node, parent);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) visitWithParent(child, callback, node);
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      visitWithParent(value, callback, node);
    }
  }
}

function unwrap(node) {
  while (/^TS(As|Satisfies|NonNull|TypeAssertion|Instantiation)Expression$/.test(node?.type))
    node = node.expression;
  return node;
}

function keyName(node, computed = false) {
  if (!computed && node?.type === "Identifier") return node.name;
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "NumericLiteral") return String(node.value);
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return undefined;
}

function dynamicImportSource(node) {
  if (node?.type === "ImportExpression") return node.source;
  if (CALL.has(node?.type) && node.callee?.type === "Import") return node.arguments[0];
  return undefined;
}

function isImportMetaUrl(node) {
  return (
    node?.type === "MemberExpression" &&
    node.object?.type === "MetaProperty" &&
    node.object.meta?.name === "import" &&
    node.object.property?.name === "meta" &&
    keyName(node.property, node.computed) === "url"
  );
}

const member = (object, key) => ({
  type: "MemberExpression",
  object,
  property: { type: "StringLiteral", value: key },
  computed: true,
});

function patternNames(pattern) {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "AssignmentPattern":
      return patternNames(pattern.left);
    case "RestElement":
      return patternNames(pattern.argument);
    case "ObjectPattern":
      return pattern.properties.flatMap((prop) =>
        patternNames(prop.type === "RestElement" ? prop : prop.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap(patternNames);
    default:
      return [];
  }
}

function isGuardedBuiltinRequire(scope, call) {
  const argument = call.arguments[0];
  if (argument?.type !== "Identifier") return false;
  const parents = new Map();
  visitWithParent(scope.ast, (node, parent) => parents.set(node, parent));
  let fn = parents.get(call);
  while (
    fn &&
    ![
      "ArrowFunctionExpression",
      "FunctionExpression",
      "FunctionDeclaration",
      "ObjectMethod",
      "ClassMethod",
      "ClassPrivateMethod",
      "StaticBlock",
    ].includes(fn.type)
  )
    fn = parents.get(fn);
  const property = fn && parents.get(fn);
  if (
    fn?.params?.length !== 1 ||
    fn.params[0]?.type !== "Identifier" ||
    fn.params[0].name !== argument.name ||
    property?.type !== "ObjectProperty" ||
    keyName(property.key, property.computed) !== "__require" ||
    fn.body.type !== "BlockStatement"
  )
    return false;
  let parameterReassigned = false;
  const bindsParameter = (pattern) => patternNames(pattern).includes(argument.name);
  visit(fn.body, (node) => {
    if (
      (node.type === "AssignmentExpression" && bindsParameter(node.left)) ||
      (node.type === "UpdateExpression" && bindsParameter(node.argument)) ||
      (node.type === "VariableDeclarator" && bindsParameter(node.id)) ||
      (["ForInStatement", "ForOfStatement"].includes(node.type) &&
        (node.left.type === "VariableDeclaration"
          ? node.left.declarations.some((declaration) => bindsParameter(declaration.id))
          : bindsParameter(node.left))) ||
      (node.type === "CatchClause" && node.param && bindsParameter(node.param)) ||
      (["FunctionDeclaration", "ClassDeclaration"].includes(node.type) &&
        node.id &&
        bindsParameter(node.id))
    )
      parameterReassigned = true;
  });
  if (parameterReassigned) return false;
  const callIndex = fn.body.body.findIndex((statement) => {
    let containsCall = false;
    visit(statement, (node) => {
      if (node === call) containsCall = true;
    });
    return containsCall;
  });
  if (callIndex < 0) return false;
  return fn.body.body.some((statement, index) => {
    const test = statement.type === "IfStatement" ? unwrap(statement.test) : undefined;
    if (index >= callIndex || test?.type !== "UnaryExpression" || test.operator !== "!")
      return false;
    const predicate = test.argument;
    const callee = predicate?.type === "CallExpression" ? predicate.callee : undefined;
    const list =
      ["MemberExpression", "OptionalMemberExpression"].includes(callee?.type) &&
      keyName(callee.property, callee.computed) === "includes"
        ? callee.object
        : undefined;
    return (
      statement.type === "IfStatement" &&
      statement.consequent.type === "ThrowStatement" &&
      list?.type === "ArrayExpression" &&
      list.elements.every(
        (item) => item?.type === "StringLiteral" && BUILTIN_IMPORTS.has(item.value),
      ) &&
      predicate.arguments?.length === 1 &&
      predicate.arguments[0].type === "Identifier" &&
      predicate.arguments[0].name === argument.name
    );
  });
}

function fileUrlPathArgument(scope, expression) {
  const node = unwrap(expression);
  if (
    node?.type !== "MemberExpression" ||
    keyName(node.property, node.computed) !== "href" ||
    node.object.type !== "CallExpression" ||
    node.object.callee.type !== "Identifier" ||
    importedName(scope, node.object.callee, "node:url") !== "pathToFileURL"
  )
    return undefined;
  return node.object.arguments[0];
}

function referenceBinding(scope, node) {
  if (!scope.references) {
    scope.references = new Map();
    traverse(scope.ast, {
      ReferencedIdentifier(path) {
        scope.references.set(path.node, path.scope.getBinding(path.node.name));
      },
    });
  }
  return scope.references.get(node);
}

function importedName(scope, local, source) {
  const binding = referenceBinding(scope, local);
  if (!binding?.constant || binding.kind !== "module") return undefined;
  const { node, parent } = binding.path;
  if (
    parent.type !== "ImportDeclaration" ||
    parent.importKind === "type" ||
    node.importKind === "type" ||
    ![source, source.replace(/^node:/, "")].includes(parent.source.value)
  )
    return undefined;
  return node.type === "ImportSpecifier" ? keyName(node.imported) : "*";
}

function isScratchRoot(scope, expression, seen = new Set(), at = expression?.start ?? Infinity) {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    if (seen.has(node.name)) return false;
    seen.add(node.name);
    const bindings = pathInitializers(scope, node, at);
    return (
      bindings.length > 0 && bindings.every((init) => isScratchRoot(scope, init, new Set(seen), at))
    );
  }
  if (node?.type === "LogicalExpression" && ["??", "||"].includes(node.operator))
    return (
      isScratchRoot(scope, node.left, new Set(seen), at) &&
      isScratchRoot(scope, node.right, new Set(seen), at)
    );
  if (
    node?.type === "MemberExpression" &&
    ["PAPERCLIP_RUN_SCRATCH_DIR", "PAPERCLIP_SCRATCH_DIR"].includes(
      keyName(node.property, node.computed),
    ) &&
    node.object.type === "MemberExpression" &&
    keyName(node.object.property, node.object.computed) === "env" &&
    node.object.object.type === "Identifier" &&
    node.object.object.name === "process" &&
    (!referenceBinding(scope, node.object.object) ||
      importedName(scope, node.object.object, "node:process") === "*")
  )
    return true;
  if (node?.type !== "CallExpression" || node.arguments.length !== 0) return false;
  if (node.callee.type === "Identifier" && importedName(scope, node.callee, "node:os") === "tmpdir")
    return true;
  return (
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    importedName(scope, node.callee.object, "node:os") === "*" &&
    keyName(node.callee.property, node.callee.computed) === "tmpdir"
  );
}

function isSafePathSegment(expression) {
  const node = unwrap(expression);
  const value =
    node?.type === "StringLiteral"
      ? node.value
      : node?.type === "TemplateLiteral" && node.expressions.length === 0
        ? node.quasis[0]?.value.cooked
        : undefined;
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !isAbsolute(value) &&
    !value.split(/[\\/]/).includes("..")
  );
}

function bindingsAt(scope, name, at) {
  const bindings = (scope.bindings.get(name) ?? []).filter((init) => init.start <= at);
  if (!bindings.length) return [];
  const lastStart = Math.max(...bindings.map((init) => init.start));
  return bindings.filter((init) => init.start === lastStart);
}

function pathInitializers(scope, node, at) {
  if (!scope.isBundleProvider) return bindingsAt(scope, node.name, at);

  // A later assignment may never run. Check the declaration and every write
  // to this binding, including writes in closures.
  const binding = referenceBinding(scope, node);
  if (!binding?.path.isVariableDeclarator()) return [];
  const { id, init } = binding.path.node;
  if (id.type !== "Identifier" || !init) return [];
  const values = [init];
  for (const write of binding.constantViolations) {
    if (!write.isAssignmentExpression({ operator: "=" }) || !write.get("left").isIdentifier())
      return [];
    values.push(write.node.right);
  }
  return values;
}

function isTemporaryOutput(
  scope,
  expression,
  seen = new Set(),
  at = expression?.start ?? Infinity,
) {
  let node = unwrap(expression);
  if (node?.type === "AwaitExpression") node = unwrap(node.argument);
  if (node?.type === "Identifier") {
    if (seen.has(node.name)) return false;
    seen.add(node.name);
    const bindings = pathInitializers(scope, node, at);
    return (
      bindings.length > 0 &&
      bindings.every((init) => isTemporaryOutput(scope, init, new Set(seen), at))
    );
  }
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
  const callee = node.callee;
  const mkdtempCall =
    importedName(scope, callee, "node:fs") === "mkdtempSync" ||
    importedName(scope, callee, "node:fs/promises") === "mkdtemp";
  if (
    mkdtempCall &&
    node.arguments.length === 1 &&
    node.arguments[0].type === "CallExpression" &&
    node.arguments[0].callee.type === "Identifier" &&
    importedName(scope, node.arguments[0].callee, "node:path") === "join" &&
    isScratchRoot(scope, node.arguments[0].arguments[0]) &&
    node.arguments[0].arguments.slice(1).every(isSafePathSegment)
  )
    return true;
  return (
    importedName(scope, callee, "node:path") === "join" &&
    node.arguments.length > 1 &&
    isTemporaryOutput(scope, node.arguments[0], seen) &&
    node.arguments.slice(1).every(isSafePathSegment)
  );
}

function sourceFileURLSpecifier(scope, expression) {
  const argument = fileUrlPathArgument(scope, expression);
  const candidates =
    argument?.type === "Identifier"
      ? bindingsAt(scope, argument.name, expression?.start ?? Infinity)
      : [argument];
  if (candidates.length !== 1) return undefined;
  for (const candidate of candidates) {
    const init = unwrap(candidate);
    if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") continue;
    if (importedName(scope, init.callee, "node:url") !== "fileURLToPath") continue;
    const url = unwrap(init.arguments[0]);
    const href =
      url?.type === "MemberExpression" && keyName(url.property, url.computed) === "href"
        ? url.object
        : url;
    if (
      href?.type === "NewExpression" &&
      href.callee.type === "Identifier" &&
      href.callee.name === "URL" &&
      (!referenceBinding(scope, href.callee) ||
        importedName(scope, href.callee, "node:url") === "URL") &&
      href.arguments[0]?.type === "StringLiteral" &&
      isImportMetaUrl(href.arguments[1])
    )
      return href.arguments[0].value;
  }
  return undefined;
}

function isGeneratedBundleImport(scope, expression) {
  const argument = fileUrlPathArgument(scope, expression);
  if (argument && isTemporaryOutput(scope, argument)) return true;
  const node = unwrap(expression);
  const isDataBundle = (value) =>
    value?.type === "TemplateLiteral" &&
    value.quasis[0]?.value.cooked?.startsWith("data:text/javascript;base64,");
  if (isDataBundle(node)) return true;
  if (node?.type !== "Identifier") return false;
  const bindings = scope.bindings.get(node.name) ?? [];
  return bindings.length > 0 && bindings.every(isDataBundle);
}

function injectedBundle(scope, node) {
  if (
    node?.type !== "CallExpression" ||
    node.callee.name !== "inject" ||
    node.arguments.length !== 1 ||
    !["kitApp", "sitePages"].includes(node.arguments[0].value)
  )
    return;
  if (importedName(scope, node.callee, "vitest") === "inject") return node.arguments[0].value;
}

function verifyBundleProvider(ctx, scope, key) {
  const site = key === "sitePages";
  const field = site ? "url" : "path";
  const build = site ? "buildSitePages" : "buildKitApp";
  const source = site ? "./helpers/site-pages" : "../ci/kit-fixture-worker";
  const setup = scope.ast.program.body.find(
    (item) => item.type === "ExportDefaultDeclaration",
  )?.declaration;
  const expected = syntax(`async function setup(project) {
    const { ${field}, cleanup } = await ${build}();
    project.provide("${key}", ${field});
    return cleanup;
  }`).program.body[0];
  if (
    setup?.params?.[0]?.name !== "project" ||
    !isNodesEquivalent(setup.body, expected.body) ||
    importedName(scope, setup.body.body[0].declarations[0].init.argument.callee, source) !== build
  )
    throw new Error(`${scope.file}: unverified bundle provider for ${key}`);

  const builder = { ...ctx.load(ctx.resolve(scope.file, source)), isBundleProvider: true };
  const outputs = [];
  traverse(builder.ast, {
    ReturnStatement(path) {
      const fn = path.getFunctionParent();
      if (fn?.node.id?.name === build && fn.parentPath.isExportNamedDeclaration())
        outputs.push(path.node.argument);
    },
  });
  const result = outputs[0];
  const prop = result?.properties?.[0];
  if (
    outputs.length !== 1 ||
    result?.type !== "ObjectExpression" ||
    result.properties.length !== 2 ||
    prop?.type !== "ObjectProperty" ||
    prop.computed ||
    prop.key.name !== field ||
    result.properties[1].key?.name !== "cleanup" ||
    !isTemporaryOutput(builder, site ? fileUrlPathArgument(builder, prop.value) : prop.value)
  )
    throw new Error(`${builder.file}: ${key} must be a temporary bundle`);
}

function verifyBundleProviders(ctx, globalSetup, reachable) {
  if (!ctx.bundles.size) return;
  const providers = new Set();
  for (const file of reachable) {
    const scope = ctx.load(file);
    visit(scope.ast, (node) => {
      if (!CALL.has(node.type) || keyName(node.callee.property, node.callee.computed) !== "provide")
        return;
      const key = keyName(node.arguments[0], true);
      if (key !== undefined && !ctx.bundles.has(key)) return;
      if (!globalSetup.has(file) || providers.has(key) || !key)
        throw new Error(`${file}: ambiguous bundle provider`);
      verifyBundleProvider(ctx, scope, key);
      providers.add(key);
    });
  }
  for (const key of ctx.bundles)
    if (!providers.has(key)) throw new Error(`no verified globalSetup bundle provider for ${key}`);
}

function isKitCompilerImport(scope, node) {
  if (scope.file !== "ci/kit-fixture-worker.ts") return false;
  const matches = ["config", "sync/create_manifest_data"].some((part) =>
    isNodesEquivalent(
      node,
      syntax(`new URL("../${KIT_PACKAGE}/src/core/${part}/index.js", import.meta.url).href`).program
        .body[0].expression,
    ),
  );
  return matches && !referenceBinding(scope, node.object.callee);
}

// Discovery matches the factory call at the loader's lexical binding. The
// normal module scan also needs the local names and rejects ambiguous uses.
function requireLoaders(ast) {
  const createRequireNames = new Set();
  const createRequireNamespaces = new Set();
  for (const statement of ast.program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      !["node:module", "module"].includes(statement.source.value)
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier" && keyName(specifier.imported) === "createRequire")
        createRequireNames.add(specifier.local.name);
      else if (["ImportNamespaceSpecifier", "ImportDefaultSpecifier"].includes(specifier.type))
        createRequireNamespaces.add(specifier.local.name);
    }
  }
  const loaders = new Map();
  let unverified = false;
  visit(ast, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      const init = node.init.type === "AwaitExpression" ? node.init.argument : node.init;
      if (["node:module", "module"].includes(keyName(dynamicImportSource(init), true)))
        createRequireNamespaces.add(node.id.name);
    }
  });
  const isCreateRequireReference = (expression) => {
    if (expression?.type === "Identifier") return createRequireNames.has(expression.name);
    if (
      !["MemberExpression", "OptionalMemberExpression"].includes(expression?.type) ||
      keyName(expression.property, expression.computed) !== "createRequire"
    )
      return false;
    if (
      expression.object.type === "Identifier" &&
      createRequireNamespaces.has(expression.object.name)
    )
      return true;
    return (
      expression.object.type === "CallExpression" &&
      expression.object.callee.type === "Identifier" &&
      expression.object.callee.name === "require" &&
      ["node:module", "module"].includes(keyName(expression.object.arguments[0], true))
    );
  };
  const isCreateRequireFactory = (callee) => isCreateRequireReference(callee);
  const looksLikeCreateRequireFactory = (callee) =>
    callee?.type === "Identifier"
      ? callee.name === "createRequire"
      : ["MemberExpression", "OptionalMemberExpression"].includes(callee?.type) &&
        keyName(callee.property, callee.computed) === "createRequire";
  const markCreateRequireBinding = (target, init) => {
    if (!init) return;
    if (target?.type !== "Identifier") {
      let hasFactory = false;
      visit(init, (node) => {
        if (
          isCreateRequireReference(node) ||
          (["CallExpression", "OptionalCallExpression"].includes(node.type) &&
            looksLikeCreateRequireFactory(node.callee))
        )
          hasFactory = true;
      });
      if (hasFactory) unverified = true;
      const moduleObject =
        (init.type === "CallExpression" &&
          init.callee.type === "Identifier" &&
          init.callee.name === "require" &&
          ["node:module", "module"].includes(keyName(init.arguments[0], true))) ||
        (init.type === "Identifier" && createRequireNamespaces.has(init.name));
      if (moduleObject) {
        for (const property of target.properties ?? []) {
          if (
            property.type === "ObjectProperty" &&
            keyName(property.key, property.computed) === "createRequire"
          )
            for (const name of patternNames(property.value)) createRequireNames.add(name);
        }
      }
      return;
    }
    if (isCreateRequireReference(init)) {
      createRequireNames.add(target.name);
      return;
    }
    if (looksLikeCreateRequireFactory(init)) unverified = true;
    if (!["CallExpression", "OptionalCallExpression"].includes(init.type)) return;
    if (isCreateRequireFactory(init.callee)) loaders.set(init, target.name);
    else if (looksLikeCreateRequireFactory(init.callee)) unverified = true;
  };
  visit(ast, (node) => {
    if (node.type === "VariableDeclarator") markCreateRequireBinding(node.id, node.init);
    else if (node.type === "AssignmentExpression" && node.operator === "=")
      markCreateRequireBinding(node.left, node.right);
  });
  return { loaders, unverified };
}

function moduleScope(file, source, bundles) {
  const ast = syntax(source, file);
  const scope = {
    file,
    ast,
    imports: new Map(),
    bindings: new Map(),
    exports: new Map(),
    stars: [],
    loads: [],
  };
  const bind = (name, init) =>
    scope.bindings.set(name, [...(scope.bindings.get(name) ?? []), init]);
  const bindPattern = (pattern, init) => {
    if (pattern.type === "Identifier") bind(pattern.name, init);
    else if (pattern.type === "AssignmentPattern") {
      bindPattern(pattern.left, init);
      bindPattern(pattern.left, pattern.right);
    } else if (pattern.type === "ObjectPattern") {
      for (const prop of pattern.properties) {
        const key = prop.type === "ObjectProperty" ? keyName(prop.key, prop.computed) : undefined;
        if (key !== undefined) bindPattern(prop.value, member(init, key));
      }
    } else if (pattern.type === "ArrayPattern") {
      for (const [index, element] of pattern.elements.entries())
        if (element) bindPattern(element, member(init, String(index)));
    }
  };
  const { loaders, unverified } = requireLoaders(ast);
  if (unverified) throw new Error(`${file}: createRequire source is not statically verifiable`);
  const createRequireBindings = new Set(loaders.values());
  scope.createRequireBindings = createRequireBindings;
  const parents = new Map();
  visitWithParent(ast, (node, parent) => parents.set(node, parent));
  visitWithParent(ast, (node, parent) => {
    if (node.type !== "Identifier" || node.name !== "require") return;
    const enclosingFunction = (functionNode) =>
      functionNode &&
      [
        "FunctionDeclaration",
        "FunctionExpression",
        "ArrowFunctionExpression",
        "ObjectMethod",
        "ClassMethod",
        "ClassPrivateMethod",
      ].includes(functionNode.type);
    let owner = parent;
    while (owner && !enclosingFunction(owner)) owner = parents.get(owner);
    const shadowedByParameter = owner?.params?.some(
      (parameter) => parameter.type === "Identifier" && parameter.name === "require",
    );
    const methodKey =
      ["ObjectMethod", "ClassMethod", "ClassPrivateMethod"].includes(parent?.type) &&
      parent.key === node;
    const functionName =
      ["FunctionDeclaration", "FunctionExpression"].includes(parent?.type) && parent.id === node;
    const importBinding =
      ["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(
        parent?.type,
      ) && parent.local === node;
    if (shadowedByParameter || methodKey || functionName || importBinding) return;
    const directCall =
      ["CallExpression", "OptionalCallExpression"].includes(parent?.type) && parent.callee === node;
    const createRequireBinding =
      parent?.type === "VariableDeclarator" &&
      parent.id === node &&
      createRequireBindings.has(node.name);
    const memberReference =
      parent?.type === "MemberExpression" && (parent.object === node || parent.property === node);
    const propertyKey = parent?.type === "ObjectProperty" && parent.key === node;
    const mainReference =
      parent?.type === "MemberExpression" &&
      parent.object === node &&
      keyName(parent.property, parent.computed) === "main";
    if (!directCall && !createRequireBinding && !mainReference && !memberReference && !propertyKey)
      throw new Error(`${file}: require() calls are not statically verifiable`);
  });
  visit(ast, (node) => {
    if (node.type === "VariableDeclarator" && node.init) bindPattern(node.id, node.init);
    else if (node.type === "AssignmentExpression" && node.operator === "=")
      bindPattern(node.left, node.right);
  });
  visit(ast, (node) => {
    const importSource = dynamicImportSource(node);
    if (importSource !== undefined) {
      const specifier = keyName(importSource, true);
      if (specifier !== undefined) scope.loads.push(specifier);
      else if (isGeneratedBundleImport(scope, importSource)) scope.generated = true;
      else {
        const key = bundles && injectedBundle(scope, importSource);
        if (key) {
          scope.generated = true;
          bundles.add(key);
          return;
        }
        if (isKitCompilerImport(scope, importSource)) {
          scope.loads.push("@sveltejs/kit");
          return;
        }
        const source = sourceFileURLSpecifier(scope, importSource);
        if (source) scope.loads.push(source);
        else throw new Error(`${file}: dynamic module specifier is not statically verifiable`);
      }
    } else if (
      ["CallExpression", "OptionalCallExpression"].includes(node.type) &&
      ((node.callee.type === "Identifier" &&
        (node.callee.name === "require" || createRequireBindings.has(node.callee.name))) ||
        (["MemberExpression", "OptionalMemberExpression"].includes(node.callee.type) &&
          keyName(node.callee.property, node.callee.computed) === "require"))
    ) {
      const specifier = keyName(node.arguments[0], true);
      if (specifier === undefined) {
        if (createRequireBindings.has(node.callee.name) && isGuardedBuiltinRequire(scope, node))
          return;
        throw new Error(`${file}: dynamic module specifier is not statically verifiable`);
      }
      scope.loads.push(specifier);
    }
  });
  for (const statement of ast.program.body) {
    const source = statement.source?.value;
    if (source !== undefined) scope.loads.push(source);
    if (statement.type === "ImportDeclaration") {
      for (const spec of statement.specifiers) {
        let name = keyName(spec.imported);
        if (spec.type === "ImportNamespaceSpecifier") name = "*";
        if (spec.type === "ImportDefaultSpecifier") name = "default";
        scope.imports.set(spec.local.name, { source, name });
      }
    } else if (statement.type === "ExportNamedDeclaration") {
      for (const declarator of statement.declaration?.declarations ?? [])
        for (const name of patternNames(declarator.id)) scope.exports.set(name, { local: name });
      for (const spec of statement.specifiers) {
        const local = spec.type === "ExportNamespaceSpecifier" ? "*" : keyName(spec.local);
        scope.exports.set(
          keyName(spec.exported),
          source === undefined ? { local } : { source, name: local },
        );
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      scope.exports.set("default", { node: statement.declaration });
    } else if (statement.type === "ExportAllDeclaration") {
      scope.stars.push(source);
    }
  }
  return scope;
}

// Strip URL suffixes only on relative paths. A leading # denotes a package import.
function relativeImportPath(specifier) {
  return /^\.\.?\//.test(specifier) ? specifier.split(/[?#]/, 1)[0] : undefined;
}

function project(root, { workers, globalSetup } = {}) {
  const bundles = globalSetup && new Set();
  const modules = new Map();
  return {
    root,
    bundles,
    load(file, source) {
      if (!modules.has(file)) {
        try {
          modules.set(
            file,
            moduleScope(file, source ?? readFileSync(join(root, file), "utf8"), bundles),
          );
        } catch (error) {
          throw new Error(`cannot read/parse ${file}: ${error.message}`);
        }
      }
      return modules.get(file);
    },
    resolve(from, specifier) {
      if (workers && specifier === "cloudflare:workers") return WORKERS_HELPER;
      if (specifier.startsWith("#lib/") && packageRoot(root, dirname(from)) === "web") {
        const { imports } = JSON.parse(readFileSync(join(root, "web/package.json"), "utf8"));
        if (
          imports?.["#lib/*"] === "./src/lib/*" &&
          Object.keys(imports).length === 1 &&
          /^#lib\/(?:[\w-]+\/)*[\w-]+\.ts$/.test(specifier)
        )
          return join("web/src/lib", specifier.slice(5));
      }
      if (specifier === "#internal" && from.startsWith(`${KIT_PACKAGE}/src/`)) {
        const { imports } = JSON.parse(
          readFileSync(join(root, KIT_PACKAGE, "package.json"), "utf8"),
        );
        const server = "./src/exports/internal/server/index.js";
        const internal = imports?.["#internal"];
        if (
          internal?.default === server &&
          internal.workerd === server &&
          internal.browser === "./src/exports/internal/client.js" &&
          Object.keys(internal).length === 3
        )
          return join(KIT_PACKAGE, server);
      }
      const path = relativeImportPath(specifier);
      if (!path) return undefined;
      const base = normalize(join(dirname(from), path));
      return [
        base,
        base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2"),
        ...EXTENSIONS.map((extension) => base + extension),
        ...EXTENSIONS.map((extension) => join(base, `index${extension}`)),
      ].find(
        (file) =>
          CODE.test(file) &&
          !file.startsWith("..") &&
          statSync(join(root, file), { throwIfNoEntry: false })?.isFile(),
      );
    },
  };
}

function values(ctx, scope, expression, stack = new Set()) {
  const node = unwrap(expression);
  switch (node?.type) {
    case "Identifier":
      return nameValues(ctx, scope, node.name, stack);
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const key = keyName(node.property, node.computed);
      if (key === undefined)
        return values(ctx, scope, node.object, stack).some((value) => value.global)
          ? [{ computedGlobal: true }]
          : [];
      return values(ctx, scope, node.object, stack).flatMap((value) => {
        if (value.global) return API_GLOBALS.has(key) ? [{ vitest: key }] : [];
        if (value.literal) return literalMember(ctx, value.scope, value.literal, key, stack);
        if (value.source !== undefined)
          return exportValues(ctx, value.scope, value.source, key, stack);
        return [VI_API.has(value.vitest) && key === "setConfig" ? { vitest: SET_CONFIG } : value];
      });
    }
    case "ImportExpression": {
      const specifier = keyName(node.source, true);
      return specifier === undefined ? [] : [{ scope, source: specifier }];
    }
    case "CallExpression":
    case "OptionalCallExpression": {
      if (
        node.callee.type === "Import" ||
        node.callee.name === "require" ||
        scope.createRequireBindings?.has(node.callee.name)
      ) {
        const specifier = keyName(node.arguments[0], true);
        return specifier === undefined ? [] : [{ scope, source: specifier }];
      }
      return values(ctx, scope, node.callee, stack);
    }
    case "ObjectExpression":
    case "ArrayExpression":
      return [{ scope, literal: node }];
    case "AwaitExpression":
      return values(ctx, scope, node.argument, stack);
    case "AssignmentExpression":
      if (["??=", "||=", "&&="].includes(node.operator))
        return [node.left, node.right].flatMap((side) => values(ctx, scope, side, stack));
      return values(ctx, scope, node.right, stack);
    case "TaggedTemplateExpression":
      return values(ctx, scope, node.tag, stack);
    case "ConditionalExpression":
      return [node.consequent, node.alternate].flatMap((branch) =>
        values(ctx, scope, branch, stack),
      );
    case "LogicalExpression":
      return [node.left, node.right].flatMap((branch) => values(ctx, scope, branch, stack));
    case "SequenceExpression":
      return values(ctx, scope, node.expressions.at(-1), stack);
    default:
      return [];
  }
}

function literalMember(ctx, scope, literal, key, stack) {
  const lookup = `${scope.file}\0member ${literal.start}:${key}`;
  if (stack.has(lookup)) return [];
  stack = new Set(stack).add(lookup);
  if (literal.type === "ArrayExpression") {
    const spread = literal.elements.some((element) => element?.type === "SpreadElement");
    return (spread ? literal.elements : [literal.elements[Number(key)]]).flatMap((element) =>
      element?.type === "SpreadElement"
        ? values(ctx, scope, member(element.argument, key), stack)
        : values(ctx, scope, element, stack),
    );
  }
  return literal.properties.flatMap((prop) => {
    if (prop.type === "SpreadElement") return values(ctx, scope, member(prop.argument, key), stack);
    if (prop.type === "ObjectProperty" && keyName(prop.key, prop.computed) === key)
      return values(ctx, scope, prop.value, stack);
    return [];
  });
}

function nameValues(ctx, scope, name, stack) {
  const key = `${scope.file}\0${name}`;
  if (stack.has(key)) return [];
  stack.add(key);
  const found = API_GLOBALS.has(name) ? [{ vitest: name }] : [];
  if (GLOBAL_OBJECTS.has(name)) found.push({ global: true });
  const imported = scope.imports.get(name);
  if (imported?.name === "*") found.push({ scope, source: imported.source });
  else if (imported) found.push(...exportValues(ctx, scope, imported.source, imported.name, stack));
  for (const init of scope.bindings.get(name) ?? []) found.push(...values(ctx, scope, init, stack));
  stack.delete(key);
  return found;
}

function exportValues(ctx, scope, source, name, stack) {
  if (source === "vitest") return [{ vitest: name }];
  const file = ctx.resolve(scope.file, source);
  if (!file && !/^\.\.?\//.test(source))
    return BUILTIN_IMPORTS.has(source) ? [] : [{ external: source, name }];
  if (!file) return [];
  return moduleExportValues(ctx, file, name, stack);
}

function moduleExportValues(ctx, file, name, stack) {
  const key = `${file}\0export ${name}`;
  if (stack.has(key)) return [];
  stack.add(key);
  const target = ctx.load(file);
  const entry = target.exports.get(name);
  let found;
  if (!entry)
    found =
      name === "default"
        ? []
        : target.stars.flatMap((star) => exportValues(ctx, target, star, name, stack));
  else if (entry.node) found = values(ctx, target, entry.node, stack);
  else if (entry.source === undefined) found = nameValues(ctx, target, entry.local, stack);
  else if (entry.name === "*") found = [{ scope: target, source: entry.source }];
  else found = exportValues(ctx, target, entry.source, entry.name, stack);
  stack.delete(key);
  return found;
}

function scanModule(ctx, scope) {
  const found = [];
  const constNames = new Set();
  const functionNames = new Set();
  const mutatedNames = new Set();
  const rootName = (node) => {
    while (node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression")
      node = node.object;
    return node?.type === "Identifier" ? node.name : undefined;
  };
  visit(scope.ast, (node) => {
    if (node.type === "VariableDeclaration" && node.kind === "const")
      for (const declaration of node.declarations)
        if (declaration.id.type === "Identifier") constNames.add(declaration.id.name);
    if (node.type === "FunctionDeclaration" && node.id?.name) functionNames.add(node.id.name);
    if (
      (node.type === "AssignmentExpression" && node.operator === "=") ||
      node.type === "UpdateExpression"
    ) {
      const name = rootName(node.left ?? node.argument);
      if (name) mutatedNames.add(name);
    }
  });
  const staticObject = (node, seen = new Set()) => {
    node = unwrap(node);
    if (node?.type === "ObjectExpression") return node;
    if (node?.type !== "Identifier" || !constNames.has(node.name) || seen.has(node.name))
      return undefined;
    const bindings = scope.bindings.get(node.name);
    if (bindings?.length !== 1) return undefined;
    seen.add(node.name);
    const object = staticObject(bindings[0], seen);
    seen.delete(node.name);
    return object;
  };
  const containsObject = (node) => {
    node = unwrap(node);
    if (node?.type === "ObjectExpression") return true;
    if (node?.type === "ConditionalExpression")
      return containsObject(node.consequent) || containsObject(node.alternate);
    if (node?.type === "LogicalExpression" || node?.type === "SequenceExpression")
      return node.type === "SequenceExpression"
        ? node.expressions.some(containsObject)
        : containsObject(node.left) || containsObject(node.right);
    return false;
  };
  const options = (node, key, strict = false) => {
    const value = unwrap(node);
    const bindings = value?.type === "Identifier" ? (scope.bindings.get(value.name) ?? []) : [];
    const object = staticObject(node);
    const staticallyCallable =
      value?.type === "Identifier" &&
      (functionNames.has(value.name) ||
        (bindings.length > 0 &&
          bindings.every((init) =>
            ["ArrowFunctionExpression", "FunctionExpression"].includes(unwrap(init)?.type),
          )));
    const importedNamespace =
      value?.type === "MemberExpression" && scope.imports.has(rootName(value));
    const unsupportedExpression =
      value !== undefined &&
      !object &&
      !staticallyCallable &&
      ![
        "ArrowFunctionExpression",
        "FunctionExpression",
        "NumericLiteral",
        "StringLiteral",
        "BooleanLiteral",
        "NullLiteral",
      ].includes(value?.type);
    if (
      strict &&
      (scope.imports.has(value?.name) ||
        importedNamespace ||
        unsupportedExpression ||
        [
          "AssignmentExpression",
          "CallExpression",
          "MemberExpression",
          "NewExpression",
          "OptionalCallExpression",
          "OptionalMemberExpression",
          "AwaitExpression",
          "ConditionalExpression",
          "LogicalExpression",
          "SequenceExpression",
        ].includes(value?.type) ||
        (value?.type === "Identifier" &&
          (!object ||
            object.type !== "ObjectExpression" ||
            !constNames.has(value.name) ||
            mutatedNames.has(value.name)) &&
          !staticallyCallable) ||
        (value?.type !== "ObjectExpression" && containsObject(value)))
    )
      throw new Error(`${scope.file}: non-static test options object reference`);
    if (!object || object.type !== "ObjectExpression") return [];
    if (strict && object.properties.some((prop) => prop.type === "SpreadElement"))
      throw new Error(`${scope.file}: test options object must not use spreads`);
    if (strict) {
      for (const prop of object.properties) {
        if (prop.computed && keyName(prop.key, true) === undefined)
          throw new Error(`${scope.file}: dynamic computed test options key`);
        if (keyName(prop.key, prop.computed) !== key) continue;
        if (prop.type !== "ObjectProperty")
          throw new Error(`${scope.file}: non-static test timeout property`);
        if (unwrap(prop.value)?.type !== "NumericLiteral")
          throw new Error(`${scope.file}: non-static test timeout value`);
      }
    }
    return object.properties
      .filter((prop) => prop.type === "ObjectProperty" && keyName(prop.key, prop.computed) === key)
      .map((prop) => prop.value);
  };
  const subDefault = (nodes) =>
    nodes
      .map(unwrap)
      .filter((limit) => limit?.type === "NumericLiteral" && limit.value < DEFAULT_TIMEOUT_MS);
  visit(scope.ast, (node) => {
    if (!CALL.has(node.type)) return;
    // Vitest reads (name, options | fn, timeout | fn): a numeric third
    // argument wins, else the second argument's options, and later
    // arguments are ignored, as are builder inputs (it.each(cases)). A
    // third-slot object (it throws since Vitest 4) still counts.
    // vi.setConfig(config) reads config.testTimeout.
    const [first, second, third] = node.arguments.map(unwrap);
    if (
      ["MemberExpression", "OptionalMemberExpression"].includes(node.callee.type) &&
      node.callee.computed &&
      keyName(node.callee.property, true) === undefined &&
      values(ctx, scope, node.callee.object).some(
        (value) =>
          value.global ||
          value.source !== undefined ||
          value.external ||
          TEST_API.has(value.vitest) ||
          VI_API.has(value.vitest),
      )
    )
      throw new Error(
        `${scope.file}:${node.loc.start.line}: dynamic computed test API access is not statically verifiable`,
      );
    const callee = values(ctx, scope, node.callee);
    if (node.callee.type === "Identifier" && callee.some((value) => value.computedGlobal))
      throw new Error(
        `${scope.file}:${node.loc.start.line}: dynamic computed test API access is not statically verifiable`,
      );
    const testApi = callee.some((value) => TEST_API.has(value.vitest));
    const setConfig = callee.some((value) => value.vitest === SET_CONFIG);
    const configInvocation =
      setConfig &&
      !(node.callee.type === "MemberExpression" && keyName(node.callee.property) === "bind");
    const testLimits = subDefault(
      third?.type === "NumericLiteral"
        ? [third]
        : [second, third].flatMap((arg) => options(arg, "timeout", testApi)),
    );
    const configLimits = subDefault(options(first, "testTimeout", configInvocation));
    if (testLimits.length + configLimits.length === 0) return;
    if (
      callee.some(
        (value) =>
          value.external && /^(?:it|test|describe|suite|setConfig)$/i.test(value.name ?? ""),
      )
    )
      throw new Error(
        `${scope.file}:${node.loc.start.line}: declared external test-like API is not statically verifiable`,
      );
    const limits = [...(testApi ? testLimits : []), ...(setConfig ? configLimits : [])];
    for (const limit of limits) found.push({ line: limit.loc.start.line, value: limit.value });
  });
  return found.sort((a, b) => a.line - b.line);
}

export function scanTestTimeouts(source, file = "test/inline.test.ts", root = repoRoot) {
  const ctx = project(root);
  return scanModule(ctx, ctx.load(file, source));
}

function configFiles(root) {
  const explicit = new Set();
  const files = new Set(
    globSync(CONFIG_GLOBS, {
      cwd: root,
      exclude: (entry) => SKIP_DIR.test(typeof entry === "string" ? entry : entry.name),
    }),
  );
  const manifest = join(root, "package.json");
  const scripts = existsSync(manifest)
    ? Object.values(JSON.parse(readFileSync(manifest, "utf8")).scripts ?? {})
    : [];
  for (const script of scripts) {
    const commands = String(script).matchAll(/\bvitest\b[^;&|]*/g);
    for (const [command] of commands) {
      if (
        /\s(?:--(?:root|dir|project|workspace|include|testTimeout|test-timeout)|-[rp])(?:=|\s|$)/.test(
          command,
        )
      )
        throw new Error(
          `package.json Vitest flags can override scanned scope or testTimeout: ${command}`,
        );
      for (const match of command.matchAll(/\s(?:--config|-c)(?:=|\s+)["']?([^\s"';&|]+)/g)) {
        const target = normalize(match[1]);
        files.add(target);
        explicit.add(target);
      }
    }
  }
  return { files: [...files].sort(), explicit };
}

// npm runs Vitest from the package root, so include globs resolve there.
function packageRoot(root, dir) {
  for (let current = dir; current !== "."; current = dirname(current))
    if (existsSync(join(root, current, "package.json"))) return current;
  return ".";
}

const BUILTIN_IMPORTS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

function isDeclaredExternalImport(root, file, specifier) {
  if (BUILTIN_IMPORTS.has(specifier)) return true;
  if (
    specifier === "$app/server" &&
    file === "web/src/lib/server/site-page.ts" &&
    packageRoot(root, dirname(file)) === "web"
  )
    return isDeclaredExternalImport(root, file, "@sveltejs/kit");
  if (specifier.startsWith("#")) return false;
  const packageName = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
  if (!packageName || packageName === "." || packageName === "..") return false;
  const base = packageRoot(root, dirname(file));
  const manifests = new Set([
    join(root, base, "package.json"),
    join(root, "package.json"),
    join(root, "web/package.json"),
  ]);
  return [...manifests].some((manifest) => {
    if (!existsSync(manifest)) return false;
    const packageJson = JSON.parse(readFileSync(manifest, "utf8"));
    const declared = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ].some((field) => Object.hasOwn(packageJson[field] ?? {}, packageName));
    if (declared) return true;
    const lockfile = manifest.replace(/package\.json$/, "package-lock.json");
    if (!existsSync(lockfile)) return false;
    const lock = JSON.parse(readFileSync(lockfile, "utf8"));
    return Object.hasOwn(lock.packages ?? {}, `node_modules/${packageName}`);
  });
}

function configRootMatchesPackage(root, config, base, ast, expression) {
  const imports = new Map();
  const namespaces = new Map();
  const defaults = new Map();
  const bindings = new Map();
  for (const statement of ast.program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier")
          imports.set(specifier.local.name, {
            module: statement.source.value,
            name: keyName(specifier.imported),
          });
        if (specifier.type === "ImportNamespaceSpecifier")
          namespaces.set(specifier.local.name, statement.source.value);
        if (specifier.type === "ImportDefaultSpecifier")
          defaults.set(specifier.local.name, statement.source.value);
      }
    } else if (statement.type === "VariableDeclaration") {
      for (const declaration of statement.declarations)
        if (declaration.id.type === "Identifier" && declaration.init)
          bindings.set(declaration.id.name, [
            ...(bindings.get(declaration.id.name) ?? []),
            { kind: statement.kind, init: declaration.init },
          ]);
    }
  }

  const cwd = resolve(root, base);
  const evaluate = (node, seen = new Set()) => {
    node = unwrap(node);
    if (node?.type === "StringLiteral") return node.value;
    if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
      return node.quasis[0].value.cooked;
    if (node?.type === "Identifier") {
      if (seen.has(node.name)) return undefined;
      const declarations = bindings.get(node.name);
      if (declarations?.length !== 1 || declarations[0].kind !== "const") return undefined;
      seen.add(node.name);
      const value = evaluate(declarations[0].init, seen);
      seen.delete(node.name);
      return value;
    }
    if (node?.type !== "CallExpression") return undefined;
    let imported;
    if (node.callee.type === "Identifier") imported = imports.get(node.callee.name);
    else if (node.callee.type === "MemberExpression" && !node.callee.computed) {
      const object =
        node.callee.object?.type === "Identifier" ? node.callee.object.name : undefined;
      imported = {
        module: namespaces.get(object) ?? defaults.get(object),
        name: keyName(node.callee.property, false),
      };
    } else return undefined;
    if (imported?.module === "node:url" && imported.name === "fileURLToPath") {
      const argument = node.arguments[0];
      if (node.arguments.length === 1 && isImportMetaUrl(argument)) return resolve(root, config);
      return undefined;
    }
    const args = node.arguments.map((argument) => evaluate(argument, seen));
    if (args.some((value) => typeof value !== "string")) return undefined;
    if (
      (imported?.module === "node:path" || imported?.module === "path") &&
      imported.name === "resolve"
    )
      return resolve(cwd, ...args);
    if (
      (imported?.module === "node:path" || imported?.module === "path") &&
      imported.name === "dirname" &&
      args.length === 1
    )
      return dirname(args[0]);
    return undefined;
  };

  const value = evaluate(expression);
  if (typeof value !== "string") return false;
  const configured = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
  return configured === cwd;
}

function workersAlias(config, ast) {
  if (!["vitest.config.ts", "tier0/vitest.config.ts"].includes(config)) return;
  const tier0 = config === "tier0/vitest.config.ts";
  const declared = (name, source) =>
    ast.program.body.some(
      (node) =>
        node.type === "ImportDeclaration" &&
        node.source.value === source &&
        node.importKind !== "type" &&
        node.specifiers.some(
          (spec) =>
            spec.type === "ImportSpecifier" &&
            spec.importKind !== "type" &&
            spec.local.name === name &&
            spec.imported.name === name,
        ),
    );
  if (!declared("resolve", "node:path") || !declared("defineConfig", "vitest/config")) return;
  if (tier0) {
    const root = syntax('const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");')
      .program.body[0];
    if (
      !declared("dirname", "node:path") ||
      !declared("fileURLToPath", "node:url") ||
      !ast.program.body.some((node) => isNodesEquivalent(node, root))
    )
      return;
  }
  const call = ast.program.body.find(
    (node) => node.type === "ExportDefaultDeclaration",
  )?.declaration;
  if (
    call?.type !== "CallExpression" ||
    call.callee.name !== "defineConfig" ||
    call.arguments.length !== 1
  )
    return;
  const options = call.arguments[0];
  if (options.type !== "ObjectExpression") return;
  const tests = options.properties.filter((prop) => keyName(prop.key, prop.computed) === "test");
  if (tests.length !== 1 || tests[0].value?.type !== "ObjectExpression") return;
  const resolutions = options.properties.filter(
    (prop) => keyName(prop.key, prop.computed) === "resolve",
  );
  const expected = syntax(
    `({ resolve: { alias: { "cloudflare:workers": resolve(${tier0 ? "repoRoot" : "import.meta.dirname"}, "${WORKERS_HELPER}") } } })`,
  ).program.body[0].expression.properties[0];
  if (resolutions.length === 1 && isNodesEquivalent(resolutions[0], expected))
    return resolutions[0].value.properties[0];
}

function verifyConfigRoots(root, config, base, ast, hasTestBlock) {
  const alias = hasTestBlock && base === "." && workersAlias(config, ast);
  const importedNames = new Map();
  const importedNamespaces = new Map();
  const importedDefaults = new Map();
  for (const statement of ast.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier")
        importedNames.set(specifier.local.name, {
          module: statement.source.value,
          name: keyName(specifier.imported),
        });
      if (specifier.type === "ImportNamespaceSpecifier")
        importedNamespaces.set(specifier.local.name, statement.source.value);
      if (specifier.type === "ImportDefaultSpecifier")
        importedDefaults.set(specifier.local.name, statement.source.value);
    }
  }
  const safeConfigCall = (callee) => {
    if (
      ["MemberExpression", "OptionalMemberExpression"].includes(callee?.type) &&
      !callee.computed
    ) {
      const object = callee.object?.type === "Identifier" ? callee.object.name : undefined;
      const module = importedNamespaces.get(object) ?? importedDefaults.get(object);
      const name = keyName(callee.property, false);
      if (name === "defineConfig" && ["vite", "vitest/config"].includes(module)) return true;
      if (["resolve", "dirname"].includes(name) && ["node:path", "path"].includes(module))
        return true;
      if (name === "fileURLToPath" && module === "node:url") return true;
    }
    if (callee?.type !== "Identifier") return false;
    const imported = importedNames.get(callee.name);
    if (!imported) return false;
    return (
      (imported.name === "defineConfig" && ["vite", "vitest/config"].includes(imported.module)) ||
      (imported.name === "resolve" && ["node:path", "path"].includes(imported.module)) ||
      (imported.name === "dirname" && ["node:path", "path"].includes(imported.module)) ||
      (imported.name === "fileURLToPath" && imported.module === "node:url")
    );
  };
  visit(ast, (node) => {
    if (hasTestBlock && node.type === "ImportExpression")
      throw new Error(`${config}: config calls are not statically verifiable`);
    if (hasTestBlock && ["CallExpression", "OptionalCallExpression"].includes(node.type)) {
      const callee = node.callee;
      const property = ["MemberExpression", "OptionalMemberExpression"].includes(callee?.type)
        ? keyName(callee.property, callee.computed)
        : undefined;
      if (callee?.type === "Identifier" && callee.name === "mergeConfig")
        throw new Error(
          `${config}: config composition with mergeConfig is not statically verifiable`,
        );
      if (property === "mergeConfig")
        throw new Error(
          `${config}: config composition with mergeConfig is not statically verifiable`,
        );
      if (property === "assign")
        throw new Error(
          `${config}: config composition with Object.assign is not statically verifiable`,
        );
      if (
        property &&
        ["defineProperty", "defineProperties", "set", "setPrototypeOf", "create"].includes(property)
      )
        throw new Error(`${config}: config root mutation is not statically verifiable`);
      if (
        ["MemberExpression", "OptionalMemberExpression"].includes(callee?.type) &&
        callee.computed &&
        property === undefined
      )
        throw new Error(`${config}: dynamic computed config access is not statically verifiable`);
      if (!safeConfigCall(callee))
        throw new Error(`${config}: config calls are not statically verifiable`);
    }
    if (hasTestBlock && node.type === "NewExpression")
      throw new Error(`${config}: config construction is not statically verifiable`);
    if (hasTestBlock && ["MemberExpression", "OptionalMemberExpression"].includes(node.type)) {
      const property = keyName(node.property, node.computed);
      if (node.computed && property === undefined)
        throw new Error(`${config}: dynamic computed config access is not statically verifiable`);
      if (property === "mergeConfig")
        throw new Error(
          `${config}: config composition with mergeConfig is not statically verifiable`,
        );
      if (property === "assign")
        throw new Error(
          `${config}: config composition with Object.assign is not statically verifiable`,
        );
      if (
        ["defineProperty", "defineProperties", "set", "setPrototypeOf", "create"].includes(property)
      )
        throw new Error(`${config}: config root mutation is not statically verifiable`);
    }
    if (
      hasTestBlock &&
      node.type === "VariableDeclarator" &&
      node.id?.type === "ObjectPattern" &&
      node.id.properties.some((prop) =>
        ["assign", "defineProperty", "defineProperties", "set", "setPrototypeOf"].includes(
          prop.type === "ObjectProperty" ? keyName(prop.key, prop.computed) : undefined,
        ),
      )
    )
      throw new Error(`${config}: config root mutation is not statically verifiable`);
    if (hasTestBlock && node.type === "AssignmentExpression")
      throw new Error(`${config}: config assignments are not statically verifiable`);
    if (hasTestBlock && node.type === "UpdateExpression")
      throw new Error(`${config}: config updates are not statically verifiable`);
    if (hasTestBlock && node.type === "UnaryExpression" && node.operator === "delete")
      throw new Error(`${config}: deleting config properties is not statically verifiable`);
    if (
      hasTestBlock &&
      node.type === "ObjectProperty" &&
      node.computed &&
      keyName(node.key, true) === undefined
    )
      throw new Error(`${config}: computed config option keys must be static`);
    if (
      hasTestBlock &&
      ["ObjectProperty", "ObjectMethod"].includes(node.type) &&
      node !== alias &&
      keyName(node.key, node.computed) === "alias"
    )
      throw new Error(`${config}: resolve aliases are not statically supported`);
    if (
      hasTestBlock &&
      node.type === "ObjectProperty" &&
      keyName(node.key, node.computed) === "__proto__"
    )
      throw new Error(`${config}: config prototype changes are not statically verifiable`);
    if (
      node.type === "ObjectProperty" &&
      keyName(node.key, node.computed) === "root" &&
      !configRootMatchesPackage(root, config, base, ast, node.value)
    )
      throw new Error(`${config}: configured Vitest root must match the config package root`);
  });
  return Boolean(alias);
}

function listTestFiles(root) {
  const suites = [];
  const discovered = configFiles(root);
  for (const config of discovered.files) {
    const ast = syntax(readFileSync(join(root, config), "utf8"), config);
    const base = packageRoot(root, dirname(config));
    const blocks = [];
    visitWithParent(ast, (node, parent) => {
      if (
        node.type === "ObjectProperty" &&
        keyName(node.key, node.computed) === "test" &&
        unwrap(node.value).type === "ObjectExpression"
      )
        blocks.push({ block: unwrap(node.value), parent });
    });
    if (blocks.length === 0 && /(^|\/)vite\.config\./.test(config)) {
      if (discovered.explicit.has(config))
        throw new Error(`${config}: explicit Vitest config has no literal test block`);
      verifyConfigRoots(root, config, base, ast, false);
      continue;
    }
    if (blocks.length === 0) throw new Error(`${config} has no literal test block`);
    const workers = verifyConfigRoots(root, config, base, ast, true);
    const files = new Set(workers ? [WORKERS_HELPER] : []);
    const setupFileRoots = new Set();
    const globalSetupRoots = new Set();
    const packagePath = resolve(root, base);
    for (const { block, parent } of blocks) {
      if (parent?.type === "ObjectExpression") {
        if (parent.properties.some((prop) => prop.type === "SpreadElement"))
          throw new Error(`${config}: config options must not use object spreads`);
        if (
          parent.properties.some(
            (prop) =>
              (prop.type === "ObjectProperty" || prop.type === "ObjectMethod") &&
              prop.computed &&
              keyName(prop.key, prop.computed) === undefined,
          )
        )
          throw new Error(`${config}: computed config option keys must be static`);
        const roots = parent.properties.filter(
          (prop) => keyName(prop.key, prop.computed) === "root",
        );
        if (roots.length > 1) throw new Error(`${config}: root must be specified only once`);
        if (roots.length === 1) {
          if (
            roots[0].type !== "ObjectProperty" ||
            !configRootMatchesPackage(root, config, base, ast, roots[0].value)
          )
            throw new Error(`${config}: configured Vitest root must match the config package root`);
        }
      }
      if (block.properties.some((prop) => prop.type === "SpreadElement"))
        throw new Error(`${config}: test options must not use object spreads`);
      if (
        block.properties.some(
          (prop) =>
            (prop.type === "ObjectProperty" || prop.type === "ObjectMethod") &&
            prop.computed &&
            keyName(prop.key, prop.computed) === undefined,
        )
      )
        throw new Error(`${config}: computed test option keys must be static`);
      const option = (name) => {
        const properties = block.properties.filter(
          (prop) => keyName(prop.key, prop.computed) === name,
        );
        if (properties.length > 1)
          throw new Error(`${config}: test.${name} must be specified only once`);
        const property = properties[0];
        if (property && property.type !== "ObjectProperty") {
          const detail = ["setupFiles", "globalSetup"].includes(name)
            ? "must be a literal string or string array"
            : "must be a static property";
          throw new Error(`${config}: test.${name} ${detail}`);
        }
        return unwrap(property?.value);
      };
      for (const name of ["dir", "includeSource"])
        if (option(name) !== undefined)
          throw new Error(`${config}: test.${name} scope is not statically supported`);
      const testRoot = option("root");
      if (testRoot && !configRootMatchesPackage(root, config, base, ast, testRoot))
        throw new Error(`${config}: configured Vitest root must match the config package root`);
      const setup = option("setupFiles");
      if (setup !== undefined) {
        const setupFiles =
          setup.type === "StringLiteral"
            ? [setup.value]
            : setup.type === "ArrayExpression" &&
                setup.elements.every((item) => item?.type === "StringLiteral")
              ? setup.elements.map((item) => item.value)
              : undefined;
        if (!setupFiles)
          throw new Error(`${config}: test.setupFiles must be a literal string or string array`);
        for (const setupFile of setupFiles) {
          const file = normalize(relative(root, resolve(packagePath, setupFile)));
          if (isAbsolute(file) || file === ".." || file.startsWith(`..${sep}`))
            throw new Error(`${config}: test.setupFiles must stay inside the repository`);
          files.add(file);
          setupFileRoots.add(file);
        }
      }
      const globalSetupOption = option("globalSetup");
      if (globalSetupOption !== undefined) {
        const globalSetup =
          globalSetupOption.type === "StringLiteral"
            ? [globalSetupOption.value]
            : globalSetupOption.type === "ArrayExpression" &&
                globalSetupOption.elements.every((item) => item?.type === "StringLiteral")
              ? globalSetupOption.elements.map((item) => item.value)
              : undefined;
        if (!globalSetup)
          throw new Error(`${config}: test.globalSetup must be a literal string or string array`);
        for (const setupModule of globalSetup) {
          const file = normalize(relative(root, resolve(packagePath, setupModule)));
          if (isAbsolute(file) || file === ".." || file.startsWith(`..${sep}`))
            throw new Error(`${config}: test.globalSetup must stay inside the repository`);
          files.add(file);
          globalSetupRoots.add(file);
        }
      }
      const include = option("include");
      const projects = option("projects");
      if (
        projects !== undefined &&
        (projects.type !== "ArrayExpression" ||
          !projects.elements.every((item) => {
            const project = unwrap(item);
            return (
              project?.type === "ObjectExpression" &&
              project.properties.some(
                (property) =>
                  keyName(property.key, property.computed) === "test" &&
                  unwrap(property.value)?.type === "ObjectExpression",
              )
            );
          }))
      )
        throw new Error(`${config}: test.projects must be inline objects with literal test blocks`);
      if (!include && projects !== undefined) continue;
      if (
        include?.type !== "ArrayExpression" ||
        !include.elements.every((item) => item?.type === "StringLiteral")
      )
        throw new Error(`${config}: test.include must be a literal string array`);
      const timeout = option("testTimeout");
      if (timeout?.type !== "NumericLiteral" || timeout.value !== DEFAULT_TIMEOUT_MS)
        throw new Error(`${config}: testTimeout must be ${DEFAULT_TIMEOUT_MS}, the ledger default`);
      const matched = globSync(
        include.elements.map((item) => item.value),
        { cwd: join(root, base) },
      );
      if (matched.length === 0) throw new Error(`${config}: test.include matches no file`);
      for (const file of matched) files.add(normalize(join(base, file)));
    }
    suites.push({
      workers,
      files: [...files].sort(),
      setupFiles: setupFileRoots,
      globalSetup: globalSetupRoots,
    });
  }
  if (!suites.some((suite) => suite.files.length))
    throw new Error("no Vitest config with a test.include scope");
  return suites;
}

function ledgerGit(cwd, ...args) {
  // Hooks can export paths into a different checkout, including its index.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[key];
  return execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
}

function repositoryModules(root) {
  // Archives have no index. Use an empty one outside the source tree so
  // Git still applies the checkout's ignore rules and skips nested repos.
  const scratch = existsSync(join(root, ".git"))
    ? undefined
    : mkdtempSync(join(tmpdir(), "ledger-git-"));
  try {
    if (scratch) ledgerGit(root, "init", "--bare", "--quiet", scratch);
    const files = ledgerGit(
      root,
      ...(scratch ? [`--git-dir=${scratch}`, `--work-tree=${resolve(root)}`] : []),
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    );
    // Conflicts can list the same path at multiple stages. A tracked file
    // removed from disk stays in the index until the deletion is staged.
    return new Set(
      files
        .split("\0")
        .filter(
          (file) =>
            CODE.test(file) &&
            !/\.d\.[cm]?ts$/.test(file) &&
            statSync(join(root, file), { throwIfNoEntry: false })?.isFile(),
        ),
    );
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// A generated dependency can use a computed global for shared state or
// typed-array constructors. Follow local aliases before ruling out a call.
function onlyStorageOrConstruction(path) {
  const parent = path.parent;
  if (parent.type === "NewExpression") return parent.callee === path.node;
  const key = path.get("property").resolve();
  if (
    key.isCallExpression() &&
    key.get("callee").matchesPattern("Symbol.for") &&
    !key.scope.getBinding("Symbol")
  )
    return true;
  if (parent.type !== "VariableDeclarator" || parent.id.type !== "Identifier") return false;
  const binding = path.scope.getBinding(parent.id.name);
  return (
    binding?.constant &&
    binding.referencePaths.length > 0 &&
    binding.referencePaths.every(
      (ref) => ref.parent.type === "NewExpression" && ref.parent.callee === ref.node,
    )
  );
}

function usesVitestGlobal(path, discoveryRoot, seen = new Set()) {
  if (seen.has(path.node)) return false;
  seen.add(path.node);
  while (unwrap(path.parent) === path.node) path = path.parentPath;
  const parent = path.parent;
  if (parent.object === path.node) {
    const key = keyName(parent.property, parent.computed);
    if (key !== undefined) return API_GLOBALS.has(key);
    return discoveryRoot || !onlyStorageOrConstruction(path.parentPath);
  }
  if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    const binding = path.scope.getBinding(parent.id.name);
    if (binding?.constant)
      return binding.referencePaths.some((ref) => usesVitestGlobal(ref, discoveryRoot, seen));
  }
  // An unrelated build can use globalThis for feature detection. Require
  // a named test API before treating an ignored dependency as a new root.
  if (!discoveryRoot && parent.type === "VariableDeclarator" && parent.id.type === "ObjectPattern")
    return parent.id.properties.some((prop) => API_GLOBALS.has(keyName(prop.key, prop.computed)));
  return discoveryRoot && parent.type !== "TSModuleDeclaration" && !CALL.has(parent.type);
}

function possibleRequireAlias(callee, scope) {
  // A local loader returned by createRequire can have any name.
  if (callee.type !== "Identifier") return false;
  const binding = scope.getBinding(callee.name);
  if (!binding) return false;
  return (
    CALL.has(binding.path.node.init?.type) ||
    binding.constantViolations.some((write) => CALL.has(write.node.right?.type))
  );
}

// Follow the expressions and lexical bindings that can supply a value.
// The same binding can feed several imports or refer back to itself.
function inputNodes(paths, { nested = true, stopAtCalls = false, loaders } = {}) {
  const queue = [...paths];
  const nodes = [];
  const seen = new Set();
  function input(path) {
    nodes.push(path.node);
    if (!path.isReferencedIdentifier()) return;
    const binding = path.scope.getBinding(path.node.name);
    if (!binding || seen.has(binding)) return;
    seen.add(binding);
    function assigned(pattern, value) {
      if (loaders && pattern.type === "ObjectPattern")
        for (const prop of pattern.properties)
          if (patternNames(prop.value ?? prop).includes(path.node.name)) nodes.push(prop);
      queue.push(value);
    }
    if (binding.path.isVariableDeclarator())
      assigned(binding.path.node.id, binding.path.get("init"));
    if (binding.path.isFunctionDeclaration() || binding.kind === "module") queue.push(binding.path);
    for (const write of binding.constantViolations)
      if (write.isAssignmentExpression()) assigned(write.node.left, write.get("right"));
  }
  for (let path of queue) {
    if (!path.node) continue;
    while (unwrap(path.node) !== path.node) path = path.get("expression");
    input(path);
    // A loader's arguments describe the path, not exports read by the caller.
    if (
      !nested ||
      path.isFunction() ||
      loaders?.has(path.node) ||
      (stopAtCalls && CALL.has(path.node.type))
    )
      continue;
    path.traverse({
      enter(inner) {
        input(inner);
        if (loaders?.has(inner.node)) inner.skip();
      },
      Function(inner) {
        inner.skip();
      },
    });
  }
  return nodes;
}

function mayCallLoadedTest(call, loaders, exportsUsed) {
  const callee = inputNodes([call.get("callee")], { loaders });
  if (!callee.some((node) => loaders.has(node))) return false;
  const args = call.get("arguments").slice(0, 3);
  // A runtime path can select any fixture. Match the registration against
  // its possible exports even if the caller forwards opaque arguments.
  if (
    args.length === 3 ||
    args.some((arg) => arg.isSpreadElement()) ||
    callee.some((node) => keyName(node.property, node.computed) === "setConfig")
  ) {
    for (const node of callee) {
      if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression")
        exportsUsed.add(keyName(node.property, node.computed));
      if (node.type === "ObjectProperty" || node.type === "RestElement")
        exportsUsed.add(keyName(node.key, node.computed));
    }
  }
  if (args.length === 3) {
    const second = inputNodes([args[1]], { nested: false });
    const third = inputNodes([args[2]], { nested: false });
    if (second.some((node) => isFunction(node))) return true;
    if (third.some((node) => node.type === "NumericLiteral")) return true;
    // Options can come from the same import as the test API. A call to an
    // imported helper, however, does not make its return value an import.
    if (
      inputNodes([args[1]], { stopAtCalls: true }).some(
        (node) => isModuleSpecifier(node) || loaders.has(node) || dynamicImportSource(node),
      )
    )
      return true;
  }
  return inputNodes(args).some(
    (node) =>
      (node.type === "ObjectProperty" || node.type === "ObjectMethod") &&
      ["timeout", "testTimeout"].includes(keyName(node.key, node.computed)),
  );
}

// A generated module can load repository code without a literal import in
// its producer. Find possible Vitest consumers independently of that path.
function bundleSources(ctx, scanned) {
  const sources = new Set();
  const consumers = new Map();
  const byExport = new Map();
  function addConsumer(index, key, file) {
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(file);
  }
  const roots = repositoryModules(ctx.root);
  const modules = new Set(roots);
  for (const file of modules) {
    const ast = scanned.has(file)
      ? ctx.load(file).ast
      : syntax(readFileSync(join(ctx.root, file), "utf8"), file);
    const specifiers = [];
    const loaders = new Set();
    let loaderInitializers;
    const calls = [];
    function recordSpecifier(specifier, load = true) {
      if (typeof specifier !== "string") return;
      if (specifier === "vitest") sources.add(file);
      const target = ctx.resolve(file, specifier);
      if (!target) return;
      addConsumer(consumers, target, file);
      // Ignore rules select discovery roots only. A real import can still
      // reach an ignored module that re-exports a test API.
      if (load) modules.add(target);
    }
    traverse(ast, {
      enter(path) {
        const { node, scope } = path;
        const call = CALL.has(node.type);
        if (call && node.arguments.length) calls.push(path);
        const source = node.source ?? (call ? node.arguments[0] : undefined);
        if (!source) return;
        let load =
          !!node.source ||
          !!dynamicImportSource(node) ||
          node.callee?.name === "require" ||
          keyName(node.callee?.property, node.callee?.computed) === "require";
        if (!load && call && possibleRequireAlias(node.callee, scope)) {
          loaderInitializers ??= requireLoaders(ast).loaders;
          load = inputNodes([path.get("callee")], { nested: false }).some((init) =>
            loaderInitializers.has(init),
          );
        }
        const literal = staticString(source);
        if (literal !== undefined) return recordSpecifier(literal, load);
        if (!load) return;
        loaders.add(node);
        const specifier = path.get(node.source ? "source" : "arguments.0");
        if (specifier.isTemplateLiteral()) {
          const parts = specifier
            .get("expressions")
            .map((part) => staticString(part.resolve().node));
          if (parts.every((part) => typeof part === "string"))
            recordSpecifier(
              source.quasis.map((q, i) => q.value.cooked + (parts[i] ?? "")).join(""),
            );
        }
        specifiers.push(specifier);
      },
      ReferencedIdentifier(path) {
        const name = path.node.name;
        if (!API_GLOBALS.has(name) && !GLOBAL_OBJECTS.has(name)) return;
        if (path.scope.getBinding(name)) return;
        if (API_GLOBALS.has(name) || usesVitestGlobal(path, roots.has(file))) sources.add(file);
      },
    });
    // Find paths inside URLs and other expressions. If the path is computed
    // entirely at runtime, trace calls with a possible limit back to the loader.
    for (const node of inputNodes(specifiers)) recordSpecifier(staticString(node));
    if (!loaders.size || sources.has(file)) continue;
    const exportsUsed = new Set();
    if (calls.some((call) => mayCallLoadedTest(call, loaders, exportsUsed))) {
      sources.add(file);
      continue;
    }
    for (const name of exportsUsed) {
      if (name === undefined || API_GLOBALS.has(name)) sources.add(file);
      else addConsumer(byExport, name, file);
    }
  }
  // Iterate to a fixed point so re-export chains and cycles retain their callers.
  for (const file of sources) {
    const module = ctx.load(file);
    let exposesApi = module.stars.length > 0;
    for (const name of module.exports.keys()) {
      if (!byExport.has(name) && (exposesApi || !consumers.has(file))) continue;
      const exposed = moduleExportValues(ctx, file, name, new Set()).some(
        (value) => value.vitest || value.source || value.literal || value.global,
      );
      if (!exposed) continue;
      exposesApi = true;
      for (const consumer of byExport.get(name) ?? []) sources.add(consumer);
    }
    if (exposesApi) for (const consumer of consumers.get(file) ?? []) sources.add(consumer);
  }
  return sources;
}

function scanScope(ctx, files, setupFiles, globalSetupFiles = [], known = new Set()) {
  const queue = [...files];
  const seen = new Set(queue);
  const setupReachable = new Set(setupFiles);
  for (let index = 0; index < queue.length; index++) {
    const file = queue[index];
    const module = ctx.load(file);
    for (const specifier of module.loads) {
      const target = ctx.resolve(file, specifier);
      const path = relativeImportPath(specifier);
      const resource = path && resolve(ctx.root, dirname(file), path);
      if (
        !target &&
        !(resource && existsSync(resource) && !CODE.test(resource)) &&
        specifier !== "vitest" &&
        !isDeclaredExternalImport(ctx.root, file, specifier)
      )
        throw new Error(
          `${file}: ${setupReachable.has(file) ? "setupFiles module has " : ""}unresolved non-relative import ${specifier}`,
        );
      if (target && !seen.has(target) && !known.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
    if (setupReachable.has(file))
      for (const specifier of module.loads) {
        const target = ctx.resolve(file, specifier);
        if (target) setupReachable.add(target);
      }
  }
  const globalSetupReachable = new Set();
  const pending = [...globalSetupFiles];
  while (pending.length > 0) {
    const file = pending.pop();
    if (globalSetupReachable.has(file)) continue;
    globalSetupReachable.add(file);
    for (const specifier of ctx.load(file).loads) {
      const target = ctx.resolve(file, specifier);
      if (target && seen.has(target)) pending.push(target);
    }
  }
  return { scanned: [...seen].sort(), globalSetupReachable };
}

function staticString(node) {
  node = unwrap(node);
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "NumericLiteral") return String(node.value);
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked;
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = staticString(node.left);
    const right = staticString(node.right);
    if (typeof left === "string" && typeof right === "string") return left + right;
  }
  return undefined;
}

function verifyGlobalSetupTimeouts(ctx, files) {
  for (const file of [...files].sort()) {
    const ast = ctx.load(file).ast;
    let hit = false;
    visit(ast, (node) => {
      if (
        (node.type === "Identifier" && node.name === "testTimeout") ||
        (node.type === "StringLiteral" && node.value === "testTimeout") ||
        (node.type === "TemplateLiteral" &&
          node.expressions.length === 0 &&
          node.quasis[0]?.value.cooked === "testTimeout") ||
        (node.type === "BinaryExpression" &&
          node.operator === "+" &&
          staticString(node) === "testTimeout")
      )
        hit = true;
    });
    if (hit) throw new Error(`${file}: globalSetup module must not reference testTimeout`);
    const writeTargets = [];
    visit(ast, (node) => {
      if (node.type === "AssignmentExpression") writeTargets.push(node.left);
      else if (["ForInStatement", "ForOfStatement"].includes(node.type))
        writeTargets.push(node.left);
      else if (node.type === "VariableDeclarator" && node.init) writeTargets.push(node.id);
      else if (node.type === "UpdateExpression") writeTargets.push(node.argument);
      else if (node.type === "UnaryExpression" && node.operator === "delete")
        writeTargets.push(node.argument);
    });
    for (const target of writeTargets)
      visit(target, (node) => {
        if (
          ["MemberExpression", "OptionalMemberExpression"].includes(node?.type) &&
          node.computed &&
          staticString(node.property) === undefined
        )
          throw new Error(
            `${file}: globalSetup module must not write through a computed member name`,
          );
      });
    visit(ast, (node) => {
      if (
        [
          "ObjectProperty",
          "ObjectMethod",
          "ClassMethod",
          "ClassPrivateMethod",
          "ClassProperty",
          "PropertyDefinition",
        ].includes(node?.type) &&
        node.computed &&
        staticString(node.key) === undefined
      )
        throw new Error(
          `${file}: globalSetup module must not use a computed key the checker cannot see through`,
        );
    });
  }
}

function tally(limits) {
  return [...limits]
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => b - a)
    .map(([ms, count]) => `${count}× ${ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`}`)
    .join(", ");
}

export function parseLedgerPins(ledgerText) {
  const lines = ledgerText.split(/\r?\n/);
  const section = lines.findIndex((line) => line.startsWith("## Remaining limits"));
  const pins = new Map();
  const mentioned = new Set();
  if (section === -1) return { pins, mentioned };
  const limit = String.raw`(\d+)\s*×\s*(\d+(?:\.\d+)?)\s*(ms|s)`;
  const pinGroup = new RegExp(String.raw`^\s*\((${limit}(?:\s*,\s*${limit})*)\)`);
  for (const line of lines.slice(section + 1)) {
    if (/^##\s/.test(line)) break;
    if (!line.startsWith("|")) continue;
    const cell = line.split("|")[1] ?? "";
    for (const span of cell.matchAll(/`([^`\s:]+\.[cm]?[jt]sx?)(?::\d+(?:[,-]\d+)*)?`/g)) {
      const file = span[1];
      mentioned.add(file);
      const group = pinGroup.exec(cell.slice(span.index + span[0].length));
      if (!group) continue;
      const limits = pins.get(file) ?? new Map();
      for (const [, count, amount, unit] of group[1].matchAll(new RegExp(limit, "g"))) {
        const ms = unit === "s" ? Math.round(Number(amount) * 1000) : Number(amount);
        limits.set(ms, (limits.get(ms) ?? 0) + Number(count));
      }
      pins.set(file, limits);
    }
  }
  return { pins, mentioned };
}

export function checkLedger(root, output = console) {
  const ledgerPath = join(root, LEDGER_REL);
  if (!existsSync(ledgerPath)) {
    output.error(`timeout ledger: missing ${LEDGER_REL}`);
    return 2;
  }
  let ledgerText;
  try {
    ledgerText = readFileSync(ledgerPath, "utf8");
  } catch (error) {
    output.error(`timeout ledger: cannot read ${LEDGER_REL}: ${error.message}`);
    return 2;
  }
  const { pins, mentioned } = parseLedgerPins(ledgerText);
  let suites;
  try {
    suites = listTestFiles(root);
  } catch (error) {
    output.error(`timeout ledger: cannot enumerate Vitest scope: ${error.message}`);
    return 2;
  }
  const scanned = new Map();
  const direct = new Set();
  const bundleRoots = new Map();
  try {
    for (const suite of suites) {
      const ctx = project(root, suite);
      const { scanned: files, globalSetupReachable } = scanScope(
        ctx,
        suite.files,
        suite.setupFiles,
        suite.globalSetup,
      );
      for (const file of files) direct.add(file);
      if (files.some((file) => ctx.load(file).generated)) {
        const known = new Set(files);
        // Only the Workers mapping changes resolution between suites.
        if (!bundleRoots.has(suite.workers))
          bundleRoots.set(suite.workers, bundleSources(ctx, known));
        const roots = [...bundleRoots.get(suite.workers)].filter((file) => !known.has(file));
        const extra = scanScope(ctx, roots, [], [], known);
        files.push(...extra.scanned);
      }
      for (const file of files) scanned.set(file, scanModule(ctx, ctx.load(file)));
      verifyGlobalSetupTimeouts(ctx, globalSetupReachable);
      verifyBundleProviders(ctx, suite.globalSetup, globalSetupReachable);
    }
  } catch (error) {
    output.error(`timeout ledger: ${error.message}`);
    return 2;
  }
  const errors = [];
  for (const [rel, flagged] of scanned) {
    const pinned = tally(pins.get(rel) ?? []);
    if (flagged.length === 0) {
      if (pinned)
        errors.push(`${rel}: ledger pins ${pinned} but the file holds no sub-default test timeout`);
      continue;
    }
    const actual = new Map();
    for (const hit of flagged) actual.set(hit.value, (actual.get(hit.value) ?? 0) + 1);
    const at = flagged.map((hit) => `${rel}:${hit.line} (${hit.value} ms)`).join(", ");
    if (!mentioned.has(rel)) {
      errors.push(
        `${rel}: ${flagged.length} sub-default test timeout(s) with no ledger row: ${at}`,
      );
    } else if (!pinned) {
      errors.push(`${rel}: ledger row names the file but carries no (N× <limit>) pin: ${at}`);
    } else if (pinned !== tally(actual)) {
      errors.push(`${rel}: ledger pins ${pinned} but the file holds ${tally(actual)}: ${at}`);
    }
  }
  for (const [rel, limits] of pins)
    if (!direct.has(rel) && tally(limits))
      errors.push(`${rel}: ledger pins ${tally(limits)} but the file is not in the Vitest scope`);
  const pretty = errors.sort();
  for (const error of pretty) output.error(`timeout ledger: ${error}`);
  if (pretty.length) {
    output.error(`timeout ledger: ${pretty.length} file(s) out of step with the ledger.`);
    return 1;
  }
  output.log(
    `timeout ledger: ok. Scanned ${scanned.size} files across ${suites.length} Vitest configs.`,
  );
  return 0;
}

async function selftest() {
  const suite = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir(), "timeout-ledger-"),
  );
  const failures = [];
  let cases = 0;
  const ledger = (rows) =>
    [
      "# Load-sensitive tests",
      "",
      "## Remaining limits and timing asserts",
      "",
      "| Test | Limit | Why it stays |",
      "| --- | --- | --- |",
      ...rows,
      "",
      "## Other",
      "",
    ].join("\n");
  const rootConfig = (include) =>
    `export default { test: { include: ${JSON.stringify(include)}, testTimeout: 30_000 } };`;
  const defaultConfig = rootConfig([
    "test/**/*.test.ts",
    "test/**/*.test.mjs",
    "ci/audit-lifecycle.test.mjs",
  ]);
  const report = (name, ok, detail) => {
    cases += 1;
    if (ok) {
      console.log(`PASS ${name}`);
      return;
    }
    failures.push(name);
    console.error(`FAIL ${name}: ${detail}`);
  };
  const check = (name, files, rows, expected, diagnostics = [], prepare) => {
    const root = mkdtempSync(join(suite, "case-"));
    const tree = { "vitest.config.ts": defaultConfig, [LEDGER_REL]: ledger(rows), ...files };
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    prepare?.(root);
    const messages = [];
    const code = checkLedger(root, {
      log() {},
      error(text) {
        messages.push(text);
      },
    });
    const missing = diagnostics.filter((want) => !messages.some((text) => text.includes(want)));
    report(
      name,
      code === expected && missing.length === 0,
      `exit ${code} (want ${expected}), missing ${JSON.stringify(missing)}; ${messages.join("; ")}`,
    );
    return root;
  };

  try {
    check(
      "covered literals pass",
      {
        "test/a.test.ts": 'it("fast", async () => {\n  expect(1).toBe(1);\n}, 10_000);\n',
        "test/b.test.ts": 'it.each([1, 2])(\n  "mode %s",\n  async () => {},\n  3000,\n);\n',
      },
      [
        "| `test/a.test.ts` (1× 10 s) | 10 s per test | Bounds the probe |",
        "| `test/b.test.ts` (1× 3 s) | 3 s per test | Bounds disposal |",
      ],
      0,
    );

    check(
      "uncovered timeout fails with file, line and value",
      { "test/a.test.ts": 'it("fast", async () => {}, 15_000);\n' },
      [],
      1,
      ["test/a.test.ts", "test/a.test.ts:1", "15000"],
    );

    check(
      "count mismatch fails",
      {
        "test/a.test.ts":
          'it("one", async () => {}, 15_000);\nit("two", async () => {}, 15_000);\n',
      },
      ["| `test/a.test.ts` (1× 15 s) | 15 s per test | Bounds both |"],
      1,
      ["ledger pins 1× 15 s but the file holds 2× 15 s"],
    );

    check(
      "named file without a count pin fails",
      { "test/a.test.ts": 'it("fast", async () => {}, 15_000);\n' },
      ["| `test/a.test.ts` | 15 s per test | Bounds the race |"],
      1,
      ["carries no (N× <limit>) pin"],
    );

    check(
      "hooks, helpers and default-scale literals are out of scope",
      {
        "test/a.test.ts": [
          "beforeEach(async () => {}, 15_000);",
          "afterAll(async () => { await sql.end({ timeout: 1 }); });",
          'it("slow", async () => { await new Promise((r) => setTimeout(r, 3000)); }, 30_000);',
          'it("slower", async () => {}, 60_000);',
          'it("polls", async () => { await expect.poll(() => probe(), { timeout: 4000 }); });',
          'it("regex", async () => { expect(s).toMatch(/foo(bar)+/); });',
          'describe("hooks", () => { beforeAll(() => {}, 5000); onTestFinished(() => {}, 5000); });',
          'it("waits", async () => { await vi.waitFor(() => probe(), { timeout: 4000 }); });',
          "",
        ].join("\n"),
      },
      [],
      0,
    );

    check(
      "regex with parens does not swallow the timeout",
      {
        "test/a.test.ts":
          'it("parens", async () => {\n  expect(s).toMatch(/a(b|c)+\\d/);\n}, 10_000);\n',
      },
      [],
      1,
      ["test/a.test.ts:3", "10000"],
    );

    check(
      "options-form timeout is flagged",
      { "test/a.test.ts": 'it("opt", { timeout: 5000 }, async () => {});\n' },
      [],
      1,
      ["test/a.test.ts:1", "5000"],
    );

    check(
      "trailing-comma timeout forms are flagged",
      {
        "test/a.test.ts": 'it.each(modes)(\n  "mode %s",\n  async () => {},\n  3000,\n);\n',
        "test/b.test.ts": 'it("slow",\n  async () => {},\n  20000,\n);\n',
      },
      [],
      1,
      ["test/a.test.ts:4", "3000", "test/b.test.ts:3", "20000"],
    );

    check(
      "line-anchored cites match by file",
      { "test/a.test.ts": 'it("fast", async () => {}, 20_000);\n' },
      ["| `test/a.test.ts:220` (1× 20 s) | 20 s per test | Bounds the replay |"],
      0,
    );

    for (const options of [
      "{ timeout: 5000, retry: 1 }",
      "{ retry: 1, timeout: 5000 }",
      "{ timeout: 5000, }",
      '{ "timeout": 5000, retry: 1 }',
    ]) {
      check(
        `options property ${options}`,
        { "test/a.test.ts": `it("opt", ${options}, () => {});` },
        [],
        1,
        ["5000"],
      );
    }

    for (const callee of [
      "it.each<[string, Array<string>]>(cases)",
      "it.skipIf(cond)",
      "test.runIf(cond)",
      "test.for(cases)",
      "it.each`a | b\n${1} | ${2}`",
      "it.skipIf(cond).each(cases)",
      "test.concurrent",
    ]) {
      check(
        `chained call ${callee}`,
        { "test/a.test.ts": `${callee}("case", () => {}, 5000);` },
        [],
        1,
        ["5000"],
      );
    }

    check(
      "regexes after keywords cannot swallow a timeout",
      {
        "test/a.test.ts": [
          'it("return", () => { return /x\\(y/.test(s); }, 7000);',
          'it("throw", () => { throw /x\\(y/; }, 7000);',
          'it("case", () => { switch (s) { case /x\\(y/: break; } }, 7000);',
        ].join("\n"),
      },
      [],
      1,
      ["3 sub-default", "test/a.test.ts:1", "test/a.test.ts:2", "test/a.test.ts:3"],
    );

    check(
      "nested templates preserve interpolation code and ignore literal text",
      {
        "test/a.test.ts": [
          'it(`case ${"`"}`, () => {}, 5000);',
          'const name = `${it("real", () => {}, 5000)}`;',
          "it(`case ${a ? `x` : `y`}`, () => {}, 5000);",
          'const raw = `it("not code", () => {}, 5000)`;',
        ].join("\n"),
      },
      ["| `test/a.test.ts` (3× 5 s) | 5 s | Bounds probes |"],
      0,
    );

    check(
      "member calls and builder inputs are not test timeouts",
      {
        "test/a.test.ts": [
          'obj.test("not vitest", () => {}, 5000);',
          'obj . it("not vitest", () => {}, 5000);',
          'it.each([5000])("case", () => {});',
          'it.skipIf(5000)("case", () => {});',
          'it("nested option", { retry: { timeout: 5000 } }, () => {});',
        ].join("\n"),
      },
      [],
      0,
    );

    check(
      "prose cannot supply a count pin",
      { "test/a.test.ts": 'it("one", () => {}, 5000);' },
      ["| `test/a.test.ts` | 5 s | Retries 1× under load (1× 5 s) |"],
      1,
      ["carries no (N× <limit>) pin"],
    );

    check(
      "a pin only belongs to its adjacent file",
      {
        "test/a.test.ts": 'it("one", () => {}, 5000);',
        "test/b.test.ts": 'it("two", () => {}, 5000);',
      },
      ["| `test/a.test.ts`, `test/b.test.ts` (1× 5 s) | 5 s | Bounds probes |"],
      1,
      ["test/a.test.ts: ledger row names the file but carries no (N× <limit>) pin"],
    );

    check(
      "separate adjacent pins and mixed limits pass",
      {
        "test/a.test.ts": 'it("one", () => {}, 5000);',
        "test/b.test.ts": 'it("two", () => {}, 2000); it("three", () => {}, 20000);',
      },
      [
        "| `test/a.test.ts` (1× 5 s), `test/b.test.ts` (1× 2 s, 1× 20 s) | 2–20 s | Bounds probes |",
      ],
      0,
    );

    check(
      "Vitest ci include without a ledger row fails",
      { "ci/audit-lifecycle.test.mjs": 'it("child", () => {}, 2000);' },
      [],
      1,
      ["ci/audit-lifecycle.test.mjs:1", "2000"],
    );
    check(
      "Vitest ci include with a ledger row passes",
      { "ci/audit-lifecycle.test.mjs": 'it("child", () => {}, 2000);' },
      ["| `ci/audit-lifecycle.test.mjs` (1× 2 s) | 2 s | Bounds cleanup |"],
      0,
    );

    check("parse errors fail closed", { "test/a.test.ts": 'it("broken", () => {, 5000);' }, [], 2, [
      "cannot read/parse test/a.test.ts",
    ]);
    check(
      "config scope errors fail closed",
      { "vitest.config.ts": "export default { test: { include: dynamicScope } };" },
      [],
      2,
      ["cannot enumerate Vitest scope"],
    );
    check(
      "new configured include is scanned without a directory allowlist edit",
      {
        "vitest.config.ts": rootConfig(["extra/**/*.test.mjs"]),
        "extra/new.test.mjs": 'test("new", () => {}, 5000);',
      },
      [],
      1,
      ["extra/new.test.mjs:1"],
    );
    check(
      "non-pins in the Test cell do not count",
      { "test/a.test.ts": 'it("one", () => {}, 5000);' },
      ["| `test/a.test.ts` retries 1× under load | 5 s | Bounds probe |"],
      1,
      ["carries no (N× <limit>) pin"],
    );

    check(
      "describe and suite limits are per-test limits",
      {
        "test/a.test.ts": [
          'describe("trailing", () => { it("x", () => {}); }, 5000);',
          'describe("options", { timeout: 6000 }, () => {});',
          'describe.each([1])("table %s", () => {}, 7000);',
          'describe.for([1])("for %s", { timeout: 8000 }, () => {});',
          'suite("alias", () => {}, 9000);',
          'describe.skipIf(cond)("conditional", () => {}, 4000);',
        ].join("\n"),
      },
      [],
      1,
      ["6 sub-default", "a.test.ts:1 (5000 ms)", "a.test.ts:2 (6000 ms)", "a.test.ts:6 (4000 ms)"],
    );
    check(
      "a suite limit is pinned once, not per test",
      {
        "test/a.test.ts":
          'describe("s", { timeout: 5000 }, () => { it("a", () => {}); it("b", () => {}); });',
      },
      ["| `test/a.test.ts` (1× 5 s) | 5 s per test | Bounds the suite |"],
      0,
    );

    check(
      "assigned, chained and inline extend aliases are test APIs",
      {
        "test/a.test.ts": [
          "const mt = test.extend({ db: async ({}, use) => use(1) });",
          "const mt2 = mt.extend({});",
          "let late; late = it.extend({});",
          'mt("assigned", () => {}, 5000);',
          'mt2.skip("chained", () => {}, 5000);',
          'late("assigned later", { timeout: 5000 }, () => {});',
          'test.extend({})("inline", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["4 sub-default", "a.test.ts:4", "a.test.ts:5", "a.test.ts:6", "a.test.ts:7"],
    );
    check(
      "vitest import aliases and namespaces are APIs",
      {
        "test/a.test.ts": [
          'import { it as vit, describe as group, vi as v2 } from "vitest";',
          'import * as V from "vitest";',
          'vit("alias", () => {}, 5000);',
          'group("suite alias", { timeout: 5000 }, () => {});',
          'V.test("namespace", () => {}, 5000);',
          'V.describe.each([1])("namespace table", () => {}, 5000);',
          "v2.setConfig({ testTimeout: 5000 });",
          "V.vi.setConfig({ testTimeout: 5000 });",
        ].join("\n"),
      },
      [],
      1,
      ["6 sub-default", "a.test.ts:3", "a.test.ts:5", "a.test.ts:7", "a.test.ts:8"],
    );
    check(
      "fixtures exported by relative modules are test APIs",
      {
        "test/fixtures/base.ts": [
          'import { test as base } from "vitest";',
          "export const dbTest = base.extend({});",
          "export default base.extend({});",
          "const hidden = base;",
          "export { hidden as renamed };",
        ].join("\n"),
        "test/fixtures/index.ts":
          'export * from "./base.js";\nexport { default as defaultTest } from "./base";\n',
        "test/a.test.ts": [
          'import { dbTest } from "./fixtures/base.js";',
          'import fixtureTest from "./fixtures/base";',
          'import { renamed, defaultTest } from "./fixtures";',
          'import * as fx from "./fixtures/index.ts";',
          'dbTest("named export", () => {}, 5000);',
          'fixtureTest("default export", () => {}, 5000);',
          'renamed("renamed export", () => {}, 5000);',
          'defaultTest("re-exported default", () => {}, 5000);',
          'fx.dbTest.each([1])("star re-export via namespace", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["5 sub-default", "a.test.ts:5", "a.test.ts:6", "a.test.ts:7", "a.test.ts:8", "a.test.ts:9"],
    );
    check(
      "namespace re-exports, dynamic imports and destructuring reach vitest",
      {
        "test/fixtures/base.ts":
          'import { test as base } from "vitest";\nexport const dbTest = base.extend({});\n',
        "test/fixtures/ns.ts":
          'import * as vt from "vitest";\nexport * as fx from "./base";\nexport { vt };\n',
        "test/a.test.ts": [
          'import { fx, vt } from "./fixtures/ns";',
          'const V = await import("vitest");',
          'const { it: dynIt, describe: dynGroup, expect: notApi } = await import("vitest");',
          "const { test: picked = fallback, missing: viaDefault = test } = V;",
          "let late; ({ suite: late } = V);",
          "const ns = V; const pick = flag ? ns.expect : ns.it;",
          'fx.dbTest("namespace re-export", () => {}, 5000);',
          'vt.it("re-exported namespace binding", () => {}, 5000);',
          'V.it("dynamic import namespace", () => {}, 5000);',
          'dynIt("destructured dynamic import", () => {}, 5000);',
          'dynGroup("destructured suite", { timeout: 5000 }, () => {});',
          'picked("destructured with a default", () => {}, 5000);',
          'viaDefault("a default value", () => {}, 5000);',
          'late("destructuring assignment", () => {}, 5000);',
          '(late = V.test)("an assignment used as a value", () => {}, 5000);',
          'pick("an alias read twice in one lookup", () => {}, 5000);',
          'notApi("not a test API", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["10 sub-default", "a.test.ts:7", "a.test.ts:13", "a.test.ts:15", "a.test.ts:16 (5000 ms)"],
    );
    check(
      "vi.setConfig counts under any alias",
      {
        "test/a.test.ts": [
          'import * as V from "vitest";',
          "const { setConfig } = vi;",
          "const sc = vi.setConfig;",
          "const bound = vitest.setConfig.bind(vi);",
          "const { setConfig: viaNamespace } = V.vi;",
          "setConfig({ testTimeout: 5000 });",
          "sc({ testTimeout: 5000 });",
          "bound({ testTimeout: 5000 });",
          "viaNamespace({ testTimeout: 5000 });",
          "vi.fn({ testTimeout: 5000 });",
          "vi.setConfig({ testTimeout: 60_000 });",
        ].join("\n"),
      },
      [],
      1,
      ["4 sub-default", "a.test.ts:6", "a.test.ts:7", "a.test.ts:8", "a.test.ts:9 (5000 ms)"],
    );
    check(
      "object and array literals carry API values",
      {
        "test/a.test.ts": [
          "const [first, , third = it] = [it, null];",
          "const table = { run: test, other: helper, ...{ spread: describe } };",
          "const { run } = table;",
          "const list = [...extra, suite];",
          "const [api, notApi] = [it, helper];",
          'first("array destructuring", () => {}, 5000);',
          'third("array default", () => {}, 5000);',
          'table.run("object literal member", () => {}, 5000);',
          'run("destructured object literal", () => {}, 5000);',
          'table.spread("object spread", () => {}, 5000);',
          'list[0]("array after a spread", () => {}, 5000);',
          'table.other("non-API property", () => {}, 5000);',
          'table.missing("missing property", () => {}, 5000);',
          'notApi("array non-API element", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["6 sub-default", "a.test.ts:6", "a.test.ts:10", "a.test.ts:11 (5000 ms)"],
    );
    check(
      "exports of destructured bindings are followed",
      {
        "test/fixtures/mod.ts": [
          'import * as V from "vitest";',
          "export const { it: exportedIt } = V;",
          "export const [exportedTest] = [V.test];",
        ].join("\n"),
        "test/a.test.ts": [
          'import { exportedIt, exportedTest } from "./fixtures/mod";',
          'exportedIt("object pattern export", () => {}, 5000);',
          'exportedTest("array pattern export", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["2 sub-default", "a.test.ts:2 (5000 ms)", "a.test.ts:3 (5000 ms)"],
    );
    check(
      "Vitest's argument positions decide the limit",
      {
        "test/a.test.ts": [
          'it("options win over an ignored fourth argument", { timeout: 1000 }, () => {}, 60_000);',
          'it("third argument with an extra one", () => {}, 5000, "ignored");',
          'it("a numeric third argument wins over options", { timeout: 1000 }, 60_000);',
          'it("a fourth argument is ignored", () => {}, "x", 5000);',
          'it("third-slot options still count", () => {}, { timeout: 4000 });',
          'it("fourth-slot options are ignored", () => {}, "x", { timeout: 5000 });',
        ].join("\n"),
      },
      [],
      1,
      ["3 sub-default", "a.test.ts:1 (1000 ms)", "a.test.ts:2 (5000 ms)", "a.test.ts:5 (4000 ms)"],
    );
    check(
      "mutable options object reference fails closed",
      {
        "test/a.test.ts": [
          "let opts = { timeout: 5000 };",
          'it("mutable options", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "mutated const options object reference fails closed",
      {
        "test/a.test.ts": [
          "const opts = {};",
          "opts.timeout = 5000;",
          'it("mutated options", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "spread-supplied test options fail closed",
      {
        "test/a.test.ts": [
          "const base = { timeout: 5000 };",
          "const opts = { ...base };",
          'it("spread options", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["test options object must not use spreads"],
    );
    check(
      "conditionally built test options fail closed",
      {
        "test/a.test.ts": [
          "const opts = cond ? { timeout: 5000 } : {};",
          'it("conditional options", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "mutable alias options fail closed",
      {
        "test/a.test.ts": [
          "const opts = { timeout: 5000 };",
          "let alias = opts;",
          'it("mutable alias", alias, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "conditional identifier aliases fail closed",
      {
        "test/a.test.ts": [
          "const opts = { timeout: 5000 };",
          "const other = {};",
          "const selected = cond ? opts : other;",
          'it("conditional alias", selected, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "sequence option aliases fail closed",
      {
        "test/a.test.ts": [
          "const opts = { timeout: 5000 };",
          "const selected = (setup(), opts);",
          'it("sequence alias", selected, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "parameter option references fail closed",
      { "test/a.test.ts": 'function f(q) { it("parameter options", q, () => {}); }' },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "namespace options imports fail closed",
      {
        "test/options.ts": "export const opts = { timeout: 5000 };",
        "test/a.test.ts": [
          'import * as helper from "./options";',
          'it("namespace options", helper.opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "imported options object reference fails closed",
      {
        "test/options.ts": "export const opts = { timeout: 5000 };",
        "test/a.test.ts": [
          'import { opts } from "./options";',
          'it("imported options", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "globalThis and global Vitest APIs are scanned",
      {
        "test/a.test.ts": [
          'globalThis.it("globalThis", () => {}, 5000);',
          'global.it("global", () => {}, 4000);',
          "globalThis.vi.setConfig({ testTimeout: 3000 });",
        ].join("\n"),
      },
      ["| `test/a.test.ts` (1× 5 s, 1× 4 s, 1× 3 s) | 3 limits | Bounds them |"],
      0,
    );
    check(
      "dynamic computed global Vitest APIs fail closed",
      { "test/a.test.ts": 'globalThis["i" + "t"]("hidden", () => {}, 5000);' },
      [],
      2,
      ["dynamic computed test API access is not statically verifiable"],
    );
    check(
      "dynamic computed vi APIs fail closed",
      { "test/a.test.ts": 'vi["set" + "Config"]({ testTimeout: 5000 });' },
      [],
      2,
      ["dynamic computed test API access is not statically verifiable"],
    );
    check(
      "assignment and construction options fail closed",
      {
        "test/a.test.ts": [
          'it("assignment", opts = { timeout: 5000 }, () => {});',
          'it("construction", new Options({ timeout: 4000 }), () => {});',
          'it("computed timeout", () => {}, 2000 + 3000);',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "local member options references fail closed",
      {
        "test/a.test.ts": [
          "const holder = { opts: { timeout: 5000 } };",
          'it("member", holder.opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "optional and computed member options references fail closed",
      {
        "test/a.test.ts": [
          "const holder = { opts: { timeout: 5000 } };",
          'it("optional", holder?.opts, () => {});',
          'it("computed", holder["opts"], () => {});',
          'it("third slot", () => {}, holder.opts);',
          "vi.setConfig(holder.opts);",
        ].join("\n"),
      },
      [],
      2,
      ["non-static test options object reference"],
    );
    check(
      "non-literal timeout values fail closed",
      {
        "test/a.test.ts": [
          "const limit = 5000;",
          "const opts = { timeout: limit };",
          'it("variable timeout", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test timeout value"],
    );
    check(
      "getter timeout options fail closed",
      {
        "test/a.test.ts": [
          "const opts = { get timeout() { return 5000; } };",
          'it("getter timeout", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["non-static test timeout property"],
    );
    check(
      "dynamic computed timeout keys fail closed",
      {
        "test/a.test.ts": [
          'const key = "timeout";',
          "const opts = { [key]: 5000 };",
          'it("computed timeout", opts, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["dynamic computed test options key"],
    );
    check(
      "CommonJS require Vitest APIs are scanned",
      {
        "test/a.test.ts": [
          'const { it: test } = require("vitest");',
          'test("required API", () => {}, 5000);',
        ].join("\n"),
      },
      ["| `test/a.test.ts` (1× 5 s) | 5 s per test | Covers require |"],
      0,
    );
    check(
      "CommonJS required helper modules are scanned",
      {
        "test/a.test.ts": 'require("./helper.cjs");',
        "test/helper.cjs": 'it("required helper", () => {}, 4000);',
      },
      ["| `test/helper.cjs` (1× 4 s) | 4 s per test | Covers helper |"],
      0,
    );
    check(
      "bare module createRequire follows relative helpers",
      {
        "test/a.test.ts": [
          'import { createRequire } from "module";',
          "const req = createRequire(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("bare module helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "namespace createRequire follows relative helpers",
      {
        "test/a.test.ts": [
          'import * as module from "node:module";',
          "const req = module.createRequire(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("namespace helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "destructured createRequire bindings fail closed",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const [req] = [createRequire(import.meta.url)];",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("hidden", () => {}, 5000);',
      },
      [],
      2,
      ["createRequire source is not statically verifiable"],
    );
    check(
      "createRequire factory aliases follow relative helpers",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const factory = createRequire;",
          "const req = factory(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("factory alias", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "unverified extracted createRequire factory members fail closed",
      {
        "test/a.test.ts": [
          'const module = require("module");',
          "const factory = module.createRequire;",
          "const req = factory(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("factory member", () => {}, 5000);',
      },
      [],
      2,
      ["createRequire source is not statically verifiable"],
    );
    check(
      "destructured createRequire from require module is tracked",
      {
        "test/a.test.ts": [
          'const { createRequire: cr } = require("module");',
          "const req = cr(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("destructured factory", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "optional createRequire factory calls are tracked",
      {
        "test/a.test.ts": [
          'import { createRequire as factory } from "node:module";',
          "const req = factory?.(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("optional factory", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "createRequire-loaded Vitest aliases are tracked",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const req = createRequire(import.meta.url);",
          'const { it: myTest } = req("vitest");',
          'myTest("hidden", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["test/a.test.ts:4 (5000 ms)"],
    );
    check(
      "member require calls scan literal helpers",
      {
        "test/a.test.ts": ['globalThis.require("./helper.cjs");'].join("\n"),
        "test/helper.cjs": 'it("member require", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "literal data URL imports fail closed",
      {
        "test/a.test.ts": 'await import("data:text/javascript;base64,Y29uc29sZS5sb2coMSk=");',
      },
      [],
      2,
      ["unresolved non-relative import data:text/javascript;base64"],
    );
    check(
      "reassigned temporary and data URL bindings fail closed",
      {
        "test/a.test.ts": [
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'let scratch = mkdtempSync(join(tmpdir(), "bundle-"));',
          'scratch = "test";',
          'await import(pathToFileURL(join(scratch, "helper.ts")).href);',
          'let url = "./helper.ts";',
          "url = `data:text/javascript;base64,Y29uc29sZS5sb2coMSk=`;",
          "await import(url);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "ordinary require property names and resolve calls are allowed",
      {
        "test/a.test.ts": [
          "const options = { require: true };",
          "console.log(options.require);",
          'require.resolve("./helper.cjs");',
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "require method names and shadowing parameters are allowed",
      {
        "test/a.test.ts": [
          "const object = { require() { return 1; } };",
          "class Example { require() {} }",
          "function helper(require) { return require; }",
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "aliased CommonJS require references fail closed",
      { "test/a.test.ts": ["const load = require;", "load(moduleName);"].join("\n") },
      [],
      2,
      ["require() calls are not statically verifiable"],
    );
    check(
      "assignment-bound createRequire follows relative helpers",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "let req;",
          "req = createRequire(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("assignment helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "dynamic-import module namespace createRequire follows helpers",
      {
        "test/a.test.ts": [
          'const module = await import("node:module");',
          "const req = module.createRequire(import.meta.url);",
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("dynamic namespace helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "require module createRequire follows relative helpers",
      {
        "test/a.test.ts": [
          'const req = require("module").createRequire(import.meta.url);',
          'req("./helper.cjs");',
        ].join("\n"),
        "test/helper.cjs": 'it("required module helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.cjs:1 (5000 ms)"],
    );
    check(
      "unknown createRequire factories fail closed",
      {
        "test/a.test.ts":
          'const req = helpers.createRequire(import.meta.url); req("./helper.cjs");',
      },
      [],
      2,
      ["createRequire source is not statically verifiable"],
    );
    check(
      "dynamic CommonJS module specifiers fail closed",
      { "test/a.test.ts": "require(moduleName);" },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "non-literal dynamic imports fail closed",
      { "test/a.test.ts": "await import(`./helper-${name}.ts`);" },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "temporary generated file URLs allow default timeouts",
      {
        "test/a.test.ts": [
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const scratch = mkdtempSync(join(tmpdir(), "bundle-"));',
          'const outfile = join(scratch, "bundle.mjs");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "async mkdtemp bundles allow default timeouts",
      {
        "test/a.test.ts": [
          'import { mkdtemp } from "node:fs/promises";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          "let scratch;",
          'scratch = await mkdtemp(join(tmpdir(), "kit-members-binding-"));',
          'const outfile = join(scratch, "members-load.mjs");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "async mkdtemp outside scratch roots fails closed",
      {
        "test/a.test.ts": [
          'import { mkdtemp } from "node:fs/promises";',
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const scratch = await mkdtemp(join("test", "bundle-"));',
          'const outfile = join(scratch, "bundle.mjs");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    for (const [name, root, expected] of [
      [
        "Paperclip scratch root fallback aliases are accepted",
        "const scratchRoot = process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir();",
        0,
      ],
      [
        "Paperclip scratch root inline fallbacks are accepted",
        "const scratchRoot = process.env.PAPERCLIP_RUN_SCRATCH_DIR || tmpdir();",
        0,
      ],
      [
        "Paperclip shared scratch root is accepted",
        "const scratchRoot = process.env.PAPERCLIP_SCRATCH_DIR;",
        0,
      ],
      [
        "unrelated environment roots fail closed",
        "const scratchRoot = process.env.TEST_SOURCE_DIR ?? tmpdir();",
        2,
      ],
      [
        "source directory fallback fails closed",
        'const scratchRoot = process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? "test";',
        2,
      ],
      [
        "reassigned scratch root fails closed",
        'let scratchRoot = process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(); scratchRoot = "test";',
        2,
      ],
      [
        "cyclic scratch root aliases fail closed",
        "const scratchRoot = other; const other = scratchRoot;",
        2,
      ],
    ]) {
      check(
        name,
        {
          "test/a.test.ts": [
            'import { mkdtempSync } from "node:fs";',
            'import { tmpdir } from "node:os";',
            'import { join } from "node:path";',
            'import { pathToFileURL } from "node:url";',
            root,
            'const scratch = mkdtempSync(join(scratchRoot, "bundle-"));',
            'const outfile = join(scratch, "bundle.mjs");',
            "await import(pathToFileURL(outfile).href);",
          ].join("\n"),
        },
        [],
        expected,
        expected === 2 ? ["dynamic module specifier is not statically verifiable"] : [],
      );
    }
    check(
      "Paperclip scratch root alone is not a generated bundle path",
      {
        "test/a.test.ts": [
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const outfile = join(process.env.PAPERCLIP_RUN_SCRATCH_DIR, "helper.ts");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "temporary path joins that escape the temp directory fail closed",
      {
        "test/a.test.ts": [
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const scratch = mkdtempSync(join(tmpdir(), "bundle-"));',
          'const outfile = join(scratch, "..", "helper.ts");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "absolute path resolution from temp directories fails closed",
      {
        "test/a.test.ts": [
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join, resolve } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const scratch = mkdtempSync(join(tmpdir(), "bundle-"));',
          'const outfile = resolve(scratch, "/repo/helper.ts");',
          "await import(pathToFileURL(outfile).href);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "source file URL imports remain in the helper walk",
      {
        "test/a.test.ts": [
          'import { fileURLToPath, pathToFileURL } from "node:url";',
          'const helper = fileURLToPath(new URL("./helper.ts", import.meta.url).href);',
          "await import(pathToFileURL(helper).href);",
        ].join("\n"),
        "test/helper.ts": 'it("hidden source helper", () => {}, 5000);',
      },
      [],
      1,
      ["test/helper.ts:1 (5000 ms)"],
    );
    check(
      "arbitrary file URL imports fail closed",
      {
        "test/a.test.ts": [
          'import { pathToFileURL } from "node:url";',
          'await import(pathToFileURL("./helper.ts").href);',
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "generated data URL bundles allow default timeouts",
      {
        "test/a.test.ts": [
          'const bundled = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;',
          "await import(bundled);",
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "inline generated data URL bundles allow default timeouts",
      {
        "test/a.test.ts":
          'await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);',
      },
      [],
      0,
    );
    check(
      "createRequire calls behind a literal builtin allowlist are accepted",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const helpers = { __require: (name) => { if (!["fs", "path"].includes(name)) throw new Error("blocked"); return require(name); } };',
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "inverted createRequire builtin guard fails closed",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const helpers = { __require: (name) => { if (["fs", "path"].includes(name)) throw new Error("blocked"); return require(name); } };',
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "createRequire builtin guard parameter reassignment fails closed",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const helpers = { __require: (name) => { if (!["fs"].includes(name)) throw new Error("blocked"); name = "./helper.cjs"; return require(name); } };',
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    for (const [name, reassign] of [
      ["destructuring reassignment", '({ v: name } = { v: "./helper.cjs" });'],
      ["array reassignment", "[name] = ['./helper.cjs'];"],
      ["for-of reassignment", 'for (name of ["./helper.cjs"]) { /* once */ }'],
      ["for-in reassignment", 'for (name in { "./helper.cjs": 1 }) { /* once */ }'],
      ["shadowing declaration", '{ let name = "./helper.cjs"; return require(name); }'],
      ["catch parameter shadowing", "try { void name; } catch (name) { return require(name); }"],
      ["nested function shadowing", "function run(name) { return require(name); }"],
      ["nested arrow shadowing", "const run = (name) => require(name);"],
      ["function declaration shadowing", "{ function name() {} return require(name); }"],
      ["static block scope", "class C { static { require(name); } }"],
    ]) {
      check(
        `createRequire builtin guard ${name} fails closed`,
        {
          "test/a.test.ts": [
            'import { createRequire } from "node:module";',
            "const require = createRequire(import.meta.url);",
            `const helpers = { __require: (name) => { if (!["fs"].includes(name)) throw new Error("blocked"); ${reassign} return require(name); } };`,
          ].join("\n"),
        },
        [],
        2,
        ["dynamic module specifier is not statically verifiable"],
      );
    }
    check(
      "unreachable createRequire builtin guard fails closed",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const helpers = { __require: (name) => { return require(name); if (!["fs"].includes(name)) throw new Error("blocked"); } };',
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "non-literal createRequire calls fail closed",
      {
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          "require(helperPath);",
        ].join("\n"),
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "referenced options object timeout remains pinned",
      {
        "test/a.test.ts": [
          "const opts = { timeout: 5000 };",
          'it("referenced options", opts, () => {});',
        ].join("\n"),
      },
      [],
      1,
      ["a.test.ts:1 (5000 ms)"],
    );
    check(
      "referenced vi.setConfig object timeout remains pinned",
      {
        "test/a.test.ts": ["const config = { testTimeout: 5000 };", "vi.setConfig(config);"].join(
          "\n",
        ),
      },
      [],
      1,
      ["a.test.ts:1 (5000 ms)"],
    );
    check(
      "vi.setConfig testTimeout is a per-test limit",
      {
        "test/a.test.ts": [
          "vi.setConfig({ testTimeout: 5000 });",
          "vi.setConfig({ hookTimeout: 5000, testTimeout: 60_000 });",
          'it("after", () => {});',
        ].join("\n"),
      },
      ["| `test/a.test.ts` (1× 5 s) | 5 s per test | Bounds the file |"],
      0,
    );
    check(
      "declared package test APIs with timeout literals fail closed",
      {
        "package.json": '{"devDependencies":{"test-tools":"1.0.0"}}',
        "test/a.test.ts": [
          'import { test as customTest } from "test-tools";',
          'customTest("hidden API", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      2,
      ["declared external test-like API is not statically verifiable"],
    );
    check(
      "locked transitive package imports are recognized",
      {
        "web/package.json": "{}",
        "web/package-lock.json": JSON.stringify({
          packages: { "node_modules/@tailwindcss/node": { version: "4.3.3" } },
        }),
        "test/a.test.ts": [
          'import { createRequire } from "node:module";',
          'const webRequire = createRequire("web/package.json");',
          'webRequire("@tailwindcss/node");',
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "external names containing test are not inferred as test APIs",
      {
        "package.json": '{"dependencies":{"latest-test-utils":"1.0.0"}}',
        "test/a.test.ts": [
          'import * as utils from "latest-test-utils";',
          'utils.latest("ordinary helper", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "helpers that define tests are scanned through imports",
      {
        "test/helpers/slow.ts":
          'import { it } from "vitest";\nexport function itSlow(name, fn) {\n  it(name, fn, 5000);\n}\n',
        "test/a.test.ts": 'import { itSlow } from "./helpers/slow";\nitSlow("x", () => {});',
      },
      [],
      1,
      ["test/helpers/slow.ts:3 (5000 ms)"],
    );
    check(
      "a helper with a ledger row passes",
      {
        "test/helpers/slow.ts":
          'import { it } from "vitest";\nexport function itSlow(name, fn) {\n  it(name, fn, 5000);\n}\n',
        "test/a.test.ts": 'import { itSlow } from "./helpers/slow.js";\nitSlow("x", () => {});',
      },
      ["| `test/helpers/slow.ts` (1× 5 s) | 5 s per test | Bounds the helper's tests |"],
      0,
    );
    check(
      "non-API callees stay out, and shadowing cannot hide an API",
      {
        "test/util.ts": "export const notATest = (name, fn, ms) => fn();\n",
        "test/a.test.ts": [
          'import { notATest } from "./util";',
          "const helper = (name, fn, ms) => fn();",
          'helper("plain helper", () => {}, 5000);',
          'notATest("imported helper", () => {}, 5000);',
          "function wrap() { const test = makeThing(); return test; }",
          'test("global test despite a shadowing binding", () => {}, 5000);',
          "const v = { setConfig() {} };",
          "v.setConfig({ testTimeout: 5000 });",
          'import("./util").then(() => {});',
          "let loopA, loopB; loopA = loopB; loopB = loopA;",
          'loopA("a binding cycle", () => {}, 5000);',
        ].join("\n"),
      },
      [],
      1,
      ["1 sub-default", "test/a.test.ts:6 (5000 ms)"],
    );
    check(
      "type wrappers, optional calls and static computed keys are flagged",
      {
        "test/a.test.ts": [
          'it("as const", () => {}, 5000 as const);',
          'it("satisfies", { timeout: 5000 } satisfies TestOptions, () => {});',
          'it?.("optional call", () => {}, 5000);',
          'test["skip"]("computed member", () => {}, 5000);',
          'it("computed key", { ["timeout"]: 5000 }, () => {});',
        ].join("\n"),
      },
      [],
      1,
      ["5 sub-default"],
    );

    check(
      "unlisted timeout in a setupFiles module fails",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./test/setup.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      1,
      ["test/setup.ts:1 (5000 ms)"],
    );
    const workersConfig = (tier0, mapping) => {
      const base = tier0 ? "repoRoot" : "import.meta.dirname";
      const workers = `"cloudflare:workers": resolve(${base}, "test/helpers/cloudflare-workers.ts")`;
      return [
        'import { resolve, dirname } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'import { defineConfig } from "vitest/config";',
        tier0 ? 'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");' : "",
        "export default defineConfig({",
        tier0 ? "root: repoRoot," : "",
        `resolve: { alias: { ${mapping ?? workers} } },`,
        `test: { include: ["${tier0 ? "tier0" : "test"}/**/*.test.ts"], testTimeout: 30_000 }`,
        "});",
      ].join("\n");
    };
    const workersSuites = {
      "vitest.config.ts": workersConfig(false),
      "tier0/vitest.config.ts": workersConfig(true),
      "test/worker.test.ts":
        'import { run } from "cloudflare:workers"; run("root", () => {}, 650);',
      "tier0/api.test.ts": 'import { run } from "cloudflare:workers"; run("case", () => {}, 800);',
      "test/helpers/cloudflare-workers.ts":
        'export { it as run } from "vitest"; import "./nested";',
      "test/helpers/nested.ts": "vi.setConfig({ testTimeout: 900 });",
    };
    check("both suites follow the Workers helper and its exports", workersSuites, [], 1, [
      "test/worker.test.ts:1 (650 ms)",
      "tier0/api.test.ts:1 (800 ms)",
      "test/helpers/nested.ts:1 (900 ms)",
    ]);
    check(
      "shared helper pins count once",
      workersSuites,
      [
        "| `test/worker.test.ts` (1× 650 ms) | 650 ms | Probe |",
        "| `tier0/api.test.ts` (1× 800 ms) | 800 ms | Probe |",
        "| `test/helpers/nested.ts` (1× 900 ms) | 900 ms | Probe |",
      ],
      0,
    );
    for (const mapping of [
      '"cloudflare:workers": resolve(import.meta.dirname, "test/other.ts")',
      '"cloudflare:workers": resolve(import.meta.dirname, "test/helpers/cloudflare-workers.ts"), ...other',
      '"cloudflare:workers": resolve(import.meta.dirname, "test/helpers/cloudflare-workers.ts"), second: "./other"',
    ]) {
      check(
        `reject unsupported mapping ${mapping}`,
        {
          ...workersSuites,
          "vitest.config.ts": workersConfig(false, mapping),
        },
        [],
        2,
        ["resolve aliases are not statically supported"],
      );
    }
    check(
      "aliases do not leak across configs",
      {
        ...workersSuites,
        "vitest.config.ts": defaultConfig,
      },
      [],
      2,
      ["unresolved non-relative import cloudflare:workers"],
    );
    check(
      "spread cycles still expose test APIs",
      {
        "test/a.test.ts": [
          "const base = { run: it };",
          "const group = { ...base };",
          "function copy() { const base = { ...group }; return base; }",
          'base.run("cycle", () => {}, 700);',
        ].join("\n"),
      },
      [],
      1,
      ["test/a.test.ts:4 (700 ms)"],
    );
    check(
      "web package imports follow local test APIs",
      {
        "test/a.test.ts": 'import "../web/src/hooks";',
        "web/package.json": '{"imports":{"#lib/*":"./src/lib/*"}}',
        "web/src/hooks.ts": 'import { check } from "#lib/check.ts"; check("x", () => {}, 600);',
        "web/src/lib/check.ts": 'export { test as check } from "vitest";',
      },
      [],
      1,
      ["web/src/hooks.ts:1 (600 ms)"],
    );
    const injected = {
      "package.json": '{"type":"module"}',
      "vitest.config.ts":
        'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30000, globalSetup: "test/global-site-pages.ts" } };',
      "test/a.test.ts": 'import { inject } from "vitest"; await import(inject("sitePages"));',
      "test/global-site-pages.ts": [
        'import { buildSitePages } from "./helpers/site-pages";',
        "export default async function setup(project) {",
        "  const { url, cleanup } = await buildSitePages();",
        '  project.provide("sitePages", url);',
        "  return cleanup;",
        "}",
      ].join("\n"),
      "test/helpers/site-pages.ts": [
        'import { mkdtempSync, rmSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { tmpdir } from "node:os";',
        'import { pathToFileURL } from "node:url";',
        "export async function buildSitePages() {",
        '  const dir = mkdtempSync(join(tmpdir(), "pages-"));',
        "  const cleanup = () => rmSync(dir, { recursive: true, force: true });",
        '  return { url: pathToFileURL(join(dir, "pages.js")).href, cleanup };',
        "}",
      ].join("\n"),
    };
    const marker = {
      "test/ledger-hop.mjs": 'import "./ledger-origin.mjs";',
      "test/ledger-origin.mjs": 'import { it } from "vitest"; it("marker", () => {}, 1687);',
    };
    const generatedEntry = [
      'import { writeFileSync } from "node:fs";',
      'import { pathToFileURL } from "node:url";',
      'const target = pathToFileURL("test/ledger-hop.mjs").href;',
      'const code = "import " + JSON.stringify(target);',
    ].join("\n");
    const temporary = [
      generatedEntry,
      'import { mkdtempSync } from "node:fs";',
      'import { tmpdir } from "node:os";',
      'import { join } from "node:path";',
      'const dir = mkdtempSync(join(tmpdir(), "generated-"));',
      'const path = join(dir, "bundle.mjs");',
      "writeFileSync(path, code);",
    ].join("\n");
    const dataEntry = {
      "test/a.test.ts":
        generatedEntry +
        '\nawait import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);',
    };
    for (const [name, files] of [
      ["data URL", dataEntry],
      [
        "temporary file",
        { "test/a.test.ts": temporary + "\nawait import(pathToFileURL(path).href);" },
      ],
      [
        "sitePages",
        {
          ...injected,
          "test/helpers/site-pages.ts": injected["test/helpers/site-pages.ts"]
            .replace("mkdtempSync, rmSync", "mkdtempSync, rmSync, writeFileSync")
            .replace(
              "  return { url:",
              '  const target = pathToFileURL("test/ledger-hop.mjs").href;\n  writeFileSync(join(dir, "pages.js"), "import " + JSON.stringify(target));\n  return { url:',
            ),
        },
      ],
      [
        "kitApp",
        {
          "vitest.config.ts": injected["vitest.config.ts"].replace(
            "global-site-pages",
            "global-kit-app",
          ),
          "test/a.test.ts": 'import { inject } from "vitest"; await import(inject("kitApp"));',
          "test/global-kit-app.ts": [
            'import { buildKitApp } from "../ci/kit-fixture-worker";',
            "export default async function setup(project) {",
            "  const { path, cleanup } = await buildKitApp();",
            '  project.provide("kitApp", path);',
            "  return cleanup;",
            "}",
          ].join("\n"),
          "ci/kit-fixture-worker.ts":
            temporary +
            "\nexport async function buildKitApp() { const cleanup = () => {}; return { path, cleanup }; }",
        },
      ],
    ]) {
      check(`${name} transitive source timeout`, { ...files, ...marker }, [], 1, [
        "test/ledger-origin.mjs:1 (1687 ms)",
      ]);
      check(
        `${name} default timeout`,
        {
          ...files,
          ...marker,
          "test/ledger-origin.mjs": 'import { it } from "vitest"; it("marker", () => {});',
        },
        [],
        0,
      );
      for (const [label, declaration, argument, timeout] of [
        ["literal", "", '"./fixture.mjs"', 1643],
        ["constant", 'const fixture = "./fixture.mjs";', "fixture", 1643],
        ["alias", 'const fixture = "./fixture.mjs"; const alias = fixture;', "alias", 1643],
        ["URL", 'const fixture = new URL("./fixture.mjs", import.meta.url);', "fixture.href", 1739],
        ["object", 'const fixture = { href: "./fixture.mjs" };', "fixture.href", 1739],
        ["computed path", 'const stem = "fixture";', "`./${stem}.mjs`", 1739],
        [
          "computed path with a bound limit",
          'const stem = "fixture"; const limit = 1739;',
          "`./${stem}.mjs`",
          "limit",
        ],
      ]) {
        const literal = label === "literal";
        check(
          `${name} imports a re-export via ${label}`,
          {
            ...files,
            "test/fixture.mjs": 'export { it as run } from "vitest";',
            "test/ledger-hop.mjs": [
              declaration,
              `const { run } = await import(/* @vite-ignore */ ${argument});`,
              `run("through fixture", () => {}, ${timeout});`,
            ].join("\n"),
          },
          [],
          literal ? 1 : 2,
          [
            literal
              ? "test/ledger-hop.mjs:3 (1643 ms)"
              : "test/ledger-hop.mjs: dynamic module specifier is not statically verifiable",
          ],
        );
      }
    }
    const reexport = {
      ...dataEntry,
      "test/api.ts": 'export * from "./fixture";',
      "test/fixture.ts": 'export { test as run } from "vitest";',
    };
    const source = 'import { it } from "vitest"; it("generated", () => {}, 1931);';
    const discovery = {
      ...dataEntry,
      ".gitignore": "/dist/\n/web/.svelte-kit/\n/.wrangler/\n/reports-*/\n",
    };
    for (const generatedChunk of [
      "web/.svelte-kit/cloudflare-tmp/worker/server/chunks/site-shell.js",
      "dist/worker.js",
      ".wrangler/tmp/dev-a/worker.js",
      "reports-run/viewer.js",
    ]) {
      const output = { ...discovery, [generatedChunk]: source };
      check(`unreferenced ${generatedChunk} is outside discovery`, output, [], 0);
      check(
        `explicit imports of ${generatedChunk} are still checked`,
        { ...output, "test/read.test.ts": `import "../${generatedChunk}";` },
        [],
        1,
        [`${generatedChunk}:1 (1931 ms)`],
      );
    }
    check(
      "a bundle consumer can import a test API from ignored output",
      {
        ...discovery,
        "reports-run/api.mjs": 'export { it as run } from "vitest";',
        "test/ledger-hop.mjs":
          'import { run } from "../reports-run/api.mjs"; run("x", () => {}, 1932);',
      },
      [],
      1,
      ["test/ledger-hop.mjs:1 (1932 ms)"],
    );
    const buildOutput = {
      ...discovery,
      "src/worker.ts": 'import adapter from "../dist/worker.js"; export default adapter;',
      "dist/worker.js": 'export { default } from "./chunk.js";',
      "dist/chunk.js": 'export default typeof globalThis === "object" ? import(runtime) : null;',
    };
    check(
      "a dynamic constructor in an imported build is not a test registration",
      {
        ...buildOutput,
        "dist/chunk.js":
          "const view = new globalThis[type](buffer); export default import(runtime);",
      },
      [],
      0,
    );
    check(
      "shared symbol state and constructor aliases in a generated dependency",
      {
        ...buildOutput,
        "dist/chunk.js": [
          "const id = Symbol.for('cache'); const scope = globalThis;",
          "const cache = scope[id] ??= {}; const View = globalThis[tag];",
          "const view = new View(buffer); export default import(runtime);",
        ].join(" "),
      },
      [],
      0,
    );
    for (const code of [
      "const Constructor = globalThis[key]; if (flag) new Constructor(); else Constructor('test', () => {}, 1934);",
      "const Symbol = {for: () => 'it'}; const key = Symbol.for('cache'); globalThis[key]('test', () => {}, 1934);",
      "const register = globalThis[key] ??= fallback; register('test', () => {}, 1934);",
    ]) {
      check(
        "a computed global can still register tests in an imported chunk",
        { ...buildOutput, "dist/chunk.js": code },
        [],
        2,
        ["dynamic computed test API access"],
      );
    }
    check("a global object in unrelated build output is not a test API", buildOutput, [], 0);
    check(
      "a suite import still checks the same build output",
      { ...buildOutput, "test/read.test.ts": 'import "../src/worker";' },
      [],
      2,
      ["dist/chunk.js: dynamic module specifier is not statically verifiable"],
    );
    check(
      "an explicit global test in an imported chunk still counts",
      { ...buildOutput, "dist/chunk.js": 'globalThis.it("test", () => {}, 1933);' },
      [],
      1,
      ["dist/chunk.js:1 (1933 ms)"],
    );
    check(
      "an unverified computed global call in an imported chunk is refused",
      { ...buildOutput, "dist/chunk.js": 'globalThis[key]("test", () => {}, 1933);' },
      [],
      2,
      ["dynamic computed test API access"],
    );
    const checkout = (root) => {
      ledgerGit(root, "init", "-q");
      ledgerGit(root, "add", "-f", "removed.ts");
      rmSync(join(root, "removed.ts"));
      ledgerGit(root, "init", "-q", ".claude/worktrees/copy");
    };
    const workingFiles = {
      ...discovery,
      "removed.ts": source,
      ".wrangler/tmp/dev-b/worker.js": source,
      ".claude/worktrees/copy/test/other.ts": source,
    };
    check(
      "checkout omits deleted, ignored and nested checkout files",
      workingFiles,
      [],
      0,
      [],
      checkout,
    );
    check(
      "checkout keeps new source in hidden directories with non-ASCII names",
      { ...workingFiles, ".helpers/café test.mjs": source },
      [],
      1,
      [".helpers/café test.mjs:1 (1931 ms)"],
      checkout,
    );
    check(
      "checkout keeps tracked source even when an ignore pattern matches",
      { ...workingFiles, "reports-old/kept.mjs": source },
      [],
      1,
      ["reports-old/kept.mjs:1 (1931 ms)"],
      (root) => {
        checkout(root);
        ledgerGit(root, "add", "-f", "reports-old/kept.mjs");
      },
    );
    for (const suffix of ["", "?variant", "#variant"]) {
      check(
        `bundle discovery follows a fixture import with ${suffix || "no suffix"}`,
        {
          ...reexport,
          "test/ledger-hop.mjs": [
            `import { run } from "./api.ts${suffix}";`,
            'run("marker", () => {}, 1739);',
          ].join("\n"),
        },
        [],
        1,
        ["test/ledger-hop.mjs:2 (1739 ms)"],
      );
    }
    for (const options of [
      "opts",
      "{ ...opts }",
      "opts ?? {}",
      "structuredClone(opts)",
      "{ [key]: 1861 }",
      "JSON.parse(process.env.REVIEW_OPTIONS)",
    ]) {
      check(
        `bundle discovery checks a dynamically loaded test API with ${options}`,
        {
          ...reexport,
          "test/api.ts": 'export * from "./fixture"; export const opts = { timeout: 1861 };',
          "test/ledger-hop.mjs": [
            "const { run, opts } = await import(process.env.FIXTURE);",
            'const key = "timeout";',
            `run("marker", ${options}, () => {});`,
          ].join("\n"),
        },
        [],
        2,
        ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
      );
    }
    for (const [label, consumer] of [
      [
        "renamed re-export with forwarded arguments",
        [
          "const { run: register } = await import(process.env.FIXTURE);",
          "function apply(args) { register.only(...args); }",
        ],
      ],
      [
        "namespace alias with forwarded arguments",
        [
          "const api = await import(process.env.FIXTURE);",
          "const alias = api;",
          "function apply(args) { alias.run(...args); }",
        ],
      ],
      [
        "aliased createRequire",
        [
          'import { createRequire } from "node:module";',
          "const load = createRequire(import.meta.url);",
          'const stem = "api"; const { run } = load(`./${stem}.ts`);',
          'run("marker", () => {}, 1739);',
        ],
      ],
      [
        "imported test options",
        [
          'import { opts } from "./options";',
          'const stem = "api"; const { run } = await import(`./${stem}.ts`);',
          'run("marker", opts, () => {});',
        ],
      ],
      [
        "assigned loader and opaque path",
        [
          'import { createRequire as make } from "module";',
          "let load; load = make(import.meta.url);",
          'load(process.env.FIXTURE).run("marker", () => {}, 1739);',
        ],
      ],
      [
        "imported options and callback with opaque path",
        [
          'import { opts, body } from "./options";',
          "const { run } = await import(process.env.FIXTURE);",
          'run("marker", opts, body);',
        ],
      ],
      [
        "computed fixture without a local registration",
        ['const stem = "api"; await import(`./${stem}.ts`);'],
      ],
    ]) {
      check(
        `bundle discovery checks ${label}`,
        {
          ...reexport,
          "test/options.ts": "export const opts = {timeout: 1847}; export function body() {}",
          "test/ledger-hop.mjs": consumer.join("\n"),
        },
        [],
        2,
        ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
      );
    }
    check(
      "bundle discovery follows a nested URL even without a registration in the consumer",
      {
        ...reexport,
        "test/ledger-hop.mjs":
          'const url = new URL("./api.ts", import.meta.url); await import(url.href);',
      },
      [],
      2,
      ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
    );
    check(
      "bundle discovery recognizes a named callback with a runtime limit",
      {
        ...reexport,
        "test/ledger-hop.mjs": [
          "const { run } = await import(process.env.FIXTURE);",
          "function body() {}",
          "const limit = Number(process.env.TEST_LIMIT);",
          'run("marker", body, limit);',
        ].join("\n"),
      },
      [],
      2,
      ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
    );
    check(
      "bundle discovery follows a bound limit independently of the callback",
      {
        ...reexport,
        "test/fixture.ts": 'export { test as run } from "vitest"; export function body() {}',
        "test/ledger-hop.mjs": [
          "const api = await import(process.env.FIXTURE);",
          "const value = 1739; const limit = value;",
          'api.run("marker", api.body, limit);',
        ].join("\n"),
      },
      [],
      2,
      ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
    );
    check(
      "bundle discovery traces options on an API loaded from a computed path",
      {
        ...reexport,
        "test/ledger-hop.mjs": [
          "const api = await import(process.env.FIXTURE);",
          "const options = { timeout: 1739 };",
          'api.run("marker", options, () => {});',
        ].join("\n"),
      },
      [],
      2,
      ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
    );
    check(
      "bundle discovery follows assignments and cyclic aliases through createRequire",
      {
        ...reexport,
        "test/ledger-hop.mjs": [
          'import { createRequire } from "node:module";',
          "const load = createRequire(import.meta.url);",
          "let path; const alias = path;",
          'if (process.env.ENABLED) path = alias || "./api";',
          'load(path).run("marker", () => {}, 1721);',
        ].join("\n"),
      },
      [],
      2,
      ["test/ledger-hop.mjs: dynamic module specifier is not statically verifiable"],
    );
    check(
      "unrelated calls and shadowed fixture names do not imply a Vitest load",
      {
        ...reexport,
        "test/unrelated.mjs": [
          'const path = "./api"; console.log(path);',
          'async function read() { const path = "./other"; return import(path); }',
          "const worker = await import(process.env.WORKER);",
          'worker.send("ping", data, callback); console.log("count", data, 42);',
          'worker.send("ping", worker.encode(data), callback);',
          'function publish(worker) { worker.run("event", data, callback); }',
          'const { send: run, run: unused } = worker; run("ping", data, callback);',
          'const tool = await import(paths.run); tool.send("ping", data, callback);',
          'const options = { retries: 2 }; worker.send("ping", data, options);',
          'const factory = makeService(); const send = factory(key); send("ping", () => {}, 50);',
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "bundle input calls a re-exported test API",
      {
        ...reexport,
        "test/ledger-hop.mjs": 'import { run } from "./api"; run("marker", () => {}, 1721);',
      },
      [],
      1,
      ["test/ledger-hop.mjs:1 (1721 ms)"],
    );
    check(
      "bundle input with unverifiable options fails closed",
      {
        ...dataEntry,
        "test/ledger-hop.mjs":
          'const api = globalThis; api.it("opaque", { timeout: pick() }, () => {});',
      },
      [],
      2,
      ["non-static test timeout value"],
    );
    check(
      "bundle input with an indirect Vitest import fails closed",
      {
        ...dataEntry,
        "test/ledger-hop.mjs":
          'const id = "vitest"; const { it: run } = await import(id); run("hidden", () => {}, 800);',
      },
      [],
      2,
      ["dynamic module specifier is not statically verifiable"],
    );
    check(
      "bundle-only candidates cannot validate a stale pin",
      { ...dataEntry, ...marker },
      ["| `test/ledger-origin.mjs` (1× 1687 ms) | 1687 ms | Probe |"],
      1,
      ["test/ledger-origin.mjs: ledger pins 1× 1687 ms but the file is not in the Vitest scope"],
    );
    const setupRoot = check("temporary global setup bundle", injected, [], 0);
    const { tsImport } = await import("tsx/esm/api");
    const { default: setup } = await tsImport(
      join(setupRoot, "test/global-site-pages.ts"),
      import.meta.url,
    );
    let bundleDir;
    const teardown = await setup({
      provide(key, url) {
        if (key === "sitePages") bundleDir = dirname(fileURLToPath(url));
      },
    });
    const created = bundleDir && existsSync(bundleDir);
    await teardown();
    report(
      "global setup removes its temporary bundle",
      created && !existsSync(bundleDir),
      bundleDir,
    );
    check(
      "injected bundle requires its own provider",
      {
        ...injected,
        "vitest.config.ts": defaultConfig,
      },
      [],
      2,
      ["no verified globalSetup bundle provider"],
    );
    check(
      "injected source path fails closed",
      {
        ...injected,
        "test/helpers/site-pages.ts": injected["test/helpers/site-pages.ts"].replace(
          'join(dir, "pages.js")',
          '"./helper.ts"',
        ),
      },
      [],
      2,
      ["must be a temporary bundle"],
    );
    const conditionalProvider = (initial, replacement = 'join(dir, "pages.js")') => ({
      ...injected,
      "test/source.mjs": 'import { it } from "vitest"; it("from source", () => {}, 1471);',
      "test/helpers/site-pages.ts": injected["test/helpers/site-pages.ts"].replace(
        'return { url: pathToFileURL(join(dir, "pages.js")).href, cleanup };',
        [
          `let outfile = ${initial};`,
          `if (process.env.BUILD_PAGES) outfile = ${replacement};`,
          "return { url: pathToFileURL(outfile).href, cleanup };",
        ].join("\n"),
      ),
    });
    check(
      "conditional bundle assignment cannot hide a source file",
      conditionalProvider('join(process.cwd(), "test/source.mjs")'),
      [],
      2,
      ["sitePages must be a temporary bundle"],
    );
    check(
      "a later conditional write cannot redirect a temporary bundle to source",
      conditionalProvider('join(dir, "cached.js")', 'join(process.cwd(), "test/source.mjs")'),
      [],
      2,
      ["sitePages must be a temporary bundle"],
    );
    check(
      "a generated entry cannot hide an unlisted Vitest source",
      conditionalProvider('join(dir, "cached.js")'),
      [],
      1,
      ["test/source.mjs:1 (1471 ms)"],
    );
    check(
      "conditional bundle assignment accepts two temporary outputs",
      {
        ...conditionalProvider('join(dir, "cached.js")'),
        "test/source.mjs": 'import { it } from "vitest"; it("default", () => {});',
      },
      [],
      0,
    );
    for (const [name, local] of [
      ["join", 'const join = (dir, file) => (process.env.PAGES_FIXTURES ?? "test") + "/" + file;'],
      ["pathToFileURL", 'const pathToFileURL = () => new URL("../pages.js", import.meta.url);'],
    ]) {
      check(
        `provider cannot shadow ${name} inside a block`,
        {
          ...injected,
          "test/pages.js": 'import { it } from "vitest"; it("from source", () => {}, 1471);',
          "test/helpers/site-pages.ts": injected["test/helpers/site-pages.ts"].replace(
            'return { url: pathToFileURL(join(dir, "pages.js")).href, cleanup };',
            `{ ${local} $& }`,
          ),
        },
        [],
        2,
        ["sitePages must be a temporary bundle"],
      );
    }
    check(
      "provider can call an aliased import beside a local join",
      {
        ...injected,
        "test/helpers/site-pages.ts": injected["test/helpers/site-pages.ts"]
          .replace("{ join }", "{ join as makePath }")
          .replaceAll("join(", "makePath(")
          .replace("const dir =", "const join = () => 'test'; const dir ="),
      },
      [],
      0,
    );
    check(
      "shadowed inject fails closed",
      {
        ...injected,
        "test/a.test.ts":
          'import { inject } from "vitest"; function run(inject) { return import(inject("sitePages")); }',
      },
      [],
      2,
      ["dynamic module specifier"],
    );
    check(
      "worker alias preserves global setup restrictions",
      {
        ...workersSuites,
        "vitest.config.ts": workersConfig(false).replace(
          "include:",
          'globalSetup: "test/start.ts", include:',
        ),
        "test/start.ts": 'import "cloudflare:workers";',
        "test/helpers/nested.ts": "project.testTimeout = 1;",
      },
      [],
      2,
      ["globalSetup module must not reference testTimeout"],
    );
    check(
      "unresolved non-relative setup import fails closed",
      {
        "package.json": '{"dependencies":{"@h/slow":"1.0.0"}}',
        "vitest.config.ts": [
          'export default { resolve: { alias: { "@h": "./helpers" } }, test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./test/setup.ts" } };',
        ].join("\n"),
        "test/a.test.ts": 'it("test", () => {});',
        "test/setup.ts": 'import "@h/slow";',
        "helpers/slow.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["resolve aliases are not statically supported"],
    );
    check(
      "computed resolve aliases fail closed",
      {
        "package.json": '{"dependencies":{"@h/slow":"1.0.0"}}',
        "vitest.config.ts": [
          'export default { resolve: { ["ali" + "as"]: { "@h": "./helpers" } }, test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./test/setup.ts" } };',
        ].join("\n"),
        "test/a.test.ts": 'it("test", () => {});',
        "test/setup.ts": 'import "@h/slow";',
        "helpers/slow.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["computed config option keys must be static"],
    );
    check(
      "a setupFiles timeout passes with an exact pin from its package root",
      {
        "test/ok.test.ts": 'it("ok", () => {});',
        "web/package.json": "{}",
        "web/vite.config.ts":
          'export default { test: { include: ["src/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/setup.ts"] } };',
        "web/src/a.test.ts": 'it("uses setup config", () => {});',
        "web/test/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      ["| `web/test/setup.ts` (1× 5 s) | 5 s | Sets the per-test limit |"],
      0,
    );
    check(
      "imports from a setupFiles module are scanned",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/setup.ts"] } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/setup.ts": 'import { configure } from "./setup-helper"; configure();',
        "test/setup-helper.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      1,
      ["test/setup-helper.ts:1 (5000 ms)"],
    );
    check(
      "non-literal setupFiles scope fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
      },
      [],
      2,
      ["test.setupFiles must be a literal string or string array"],
    );
    check(
      "spread-provided setupFiles scope fails closed",
      {
        "vitest.config.ts": [
          'const shared = { setupFiles: ["./test/setup.ts"] };',
          'export default { test: { ...shared, include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
        ].join("\n"),
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["test options must not use object spreads"],
    );
    check(
      "duplicate setupFiles properties fail closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./test/first.ts", setupFiles: "./test/last.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/first.ts": "// no timeout",
        "test/last.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["test.setupFiles must be specified only once"],
    );
    check(
      "computed setupFiles keys fail closed",
      {
        "vitest.config.ts": [
          'const key = "setupFiles";',
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, [key]: ["./test/setup.ts"] } };',
        ].join("\n"),
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["computed config option keys must be static"],
    );
    check(
      "clean globalSetup modules pass",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: ["./test/guard.ts"] } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/guard.ts": [
          'import { helper } from "./helper";',
          "export default function guard() { helper(); }",
        ].join("\n"),
        "test/helper.ts": "export function helper() {}",
      },
      [],
      0,
    );
    check(
      "globalSetup config mutation fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: "./test/guard.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/guard.ts": [
          "export default function guard(context) {",
          "  context.config.testTimeout = 5000;",
          "}",
        ].join("\n"),
      },
      [],
      2,
      ["globalSetup module must not reference testTimeout"],
    );
    check(
      "globalSetup transitive testTimeout fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/aaa-shared.ts"], globalSetup: ["./test/zzz-guard.ts"] } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/aaa-shared.ts": 'import "./leaf"; export const shared = 1;',
        "test/zzz-guard.ts": 'import "./aaa-shared"; export default function guard() {}',
        "test/leaf.ts": "export function tweak(context) { context.config.testTimeout = 5000; }",
      },
      [],
      2,
      ["globalSetup module must not reference testTimeout"],
    );
    check(
      "non-literal globalSetup scope fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
      },
      [],
      2,
      ["test.globalSetup must be a literal string or string array"],
    );
    check(
      "globalSetup outside the repository fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: ["../guard.ts"] } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
      },
      [],
      2,
      ["test.globalSetup must stay inside the repository"],
    );
    check(
      "globalSetup folded testTimeout key fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: "./test/guard.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/guard.ts": [
          "export default function guard(context) {",
          '  const key = "test" + "Timeout";',
          "  context.config[key] = 5000;",
          "}",
        ].join("\n"),
      },
      [],
      2,
      ["globalSetup module must not reference testTimeout"],
    );
    check(
      "globalSetup opaque computed member write fails closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: "./test/guard.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/guard.ts": [
          "export default function guard(context) {",
          "  context.config[process.env.CONFIG_KEY] = 5000;",
          "}",
        ].join("\n"),
      },
      [],
      2,
      ["must not write through a computed member name"],
    );
    check(
      "globalSetup static computed member writes pass",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, globalSetup: "./test/guard.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "test/guard.ts": [
          "const seen = {};",
          'seen["done"] = true;',
          "const counts = [];",
          "counts[0] = 1;",
          "export default function guard() { return seen.done && counts[0]; }",
        ].join("\n"),
      },
      [],
      0,
    );
    check(
      "duplicate include properties fail closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["clean/**/*.test.ts"], ["include"]: ["dirty/**/*.test.ts"], testTimeout: 30_000 } };',
        "clean/a.test.ts": 'it("clean", () => {});',
        "dirty/b.test.ts": 'it("slow", () => {}, 5000);',
      },
      [],
      2,
      ["test.include must be specified only once"],
    );
    check(
      "duplicate testTimeout properties fail closed",
      {
        "vitest.config.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, testTimeout: 60_000 } };',
        "test/a.test.ts": 'it("medium", () => {}, 40_000);',
      },
      [],
      2,
      ["test.testTimeout must be specified only once"],
    );
    check(
      "top-level root override fails closed",
      {
        "vitest.config.ts":
          'export default { root: "sub", test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./setup.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "setup.ts": "// no timeout",
        "sub/test/a.test.ts": 'it("uses setup config", () => {});',
        "sub/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["configured Vitest root must match the config package root"],
    );
    check(
      "root composed through mergeConfig fails closed",
      {
        "vitest.config.ts": [
          'import { mergeConfig, defineConfig } from "vitest/config";',
          'export default mergeConfig({ root: "sub" }, defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["./setup.ts"] } }));',
        ].join("\n"),
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "setup.ts": "// no timeout",
        "sub/test/a.test.ts": 'it("uses setup config", () => {});',
        "sub/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["config composition with mergeConfig is not statically verifiable"],
    );
    check(
      "namespace mergeConfig cannot import an unscanned root config",
      {
        "vitest.config.ts": [
          'import * as vite from "vite";',
          'import base from "./base.config";',
          'export default vite.mergeConfig(base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config composition with mergeConfig is not statically verifiable"],
    );
    check(
      "root composed through Object.assign fails closed",
      {
        "vitest.config.ts": [
          'import { defineConfig } from "vitest/config";',
          'export default Object.assign({ root: "sub" }, defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } }));',
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("root", () => {});',
      },
      [],
      2,
      ["config composition with Object.assign is not statically verifiable"],
    );
    check(
      "computed root assignment fails closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          'const key = "root";',
          'cfg[key] = "sub";',
          "export default cfg;",
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config assignments are not statically verifiable"],
    );
    check(
      "config mutation helpers fail closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          'Object.defineProperty(cfg, "root", { value: "sub" });',
          'Reflect.set(cfg, "root", "sub");',
          "export default cfg;",
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config root mutation is not statically verifiable"],
    );
    check(
      "indirect mergeConfig invocation fails closed",
      {
        "vitest.config.ts": [
          'import { mergeConfig } from "vite";',
          'import base from "./base.config";',
          'export default (0, mergeConfig)(base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config calls are not statically verifiable"],
    );
    check(
      "dynamic import beside a literal test config fails closed",
      {
        "vitest.config.ts": [
          'await import("./helper.mjs");',
          rootConfig(["test/**/*.test.ts"]),
        ].join("\n"),
        "helper.mjs": "export const ready = true;",
        "test/a.test.ts": 'it("clean", () => {});',
      },
      [],
      2,
      ["config calls are not statically verifiable"],
    );
    check(
      "dynamically imported config with a decoy test block fails closed",
      {
        "vitest.config.ts": [
          'const actual = await import("./actual-config.mjs");',
          'const decoy = { test: { include: ["clean/**/*.test.ts"], testTimeout: 30_000 } };',
          "export default actual.default;",
        ].join("\n"),
        "actual-config.mjs": rootConfig(["hidden/**/*.test.ts"]),
        "clean/a.test.ts": 'it("clean", () => {});',
        "hidden/unpinned.test.ts": 'it("unpinned", () => {}, 5000);',
      },
      [],
      2,
      ["config calls are not statically verifiable"],
    );
    check(
      "aliased Object.assign invocation fails closed",
      {
        "vitest.config.ts": [
          'import base from "./base.config";',
          "const assign = Object.assign;",
          'export default assign({}, base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config composition with Object.assign is not statically verifiable"],
    );
    check(
      "destructured composition helpers through aliases fail closed",
      {
        "vitest.config.ts": [
          'import base from "./base.config";',
          "const O = Object;",
          "const { assign: combine } = O;",
          'export default combine({}, base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config root mutation is not statically verifiable"],
    );
    check(
      "destructured mutation helpers through aliases fail closed",
      {
        "vitest.config.ts": [
          "const R = Reflect;",
          "const { set } = R;",
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          'set(cfg, "root", "sub");',
          "export default cfg;",
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config root mutation is not statically verifiable"],
    );
    check(
      "third-party config composition fails closed",
      {
        "vitest.config.ts": [
          'import merge from "lodash/merge";',
          'import base from "./base.config";',
          'export default merge({}, base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config calls are not statically verifiable"],
    );
    check(
      "prototype mutations fail closed",
      {
        "vitest.config.ts": [
          'import base from "./base.config";',
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          "cfg.__proto__ = base;",
          "export default cfg;",
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config assignments are not statically verifiable"],
    );
    check(
      "prototype object properties fail closed",
      {
        "vitest.config.ts": [
          'import base from "./base.config";',
          'export default { __proto__: base, test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config prototype changes are not statically verifiable"],
    );
    check(
      "computed merge and mutation access plus aliased receivers fail closed",
      {
        "vitest.config.ts": [
          'import * as vite from "vite";',
          'import base from "./base.config";',
          "const O = Object;",
          "const R = Reflect;",
          "const d = O.defineProperty;",
          'const cfg = vite["merge" + "Config"](base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
          'O["assi" + "gn"](cfg, {});',
          'd(cfg, "root", { value: "sub" });',
          'R.set(cfg, "root", "sub");',
          'Reflect.defineProperty(cfg, "root", { value: "sub" });',
          'Object.defineProperties(cfg, { ["ro" + "ot"]: { value: "sub" } });',
          "export default cfg;",
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["config root mutation is not statically verifiable"],
    );
    check(
      "computed config method names fail closed",
      {
        "vitest.config.ts": [
          'import * as vite from "vite";',
          'import base from "./base.config";',
          'export default vite["merge" + "Config"](base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("unlisted", () => {}, 5000);',
      },
      [],
      2,
      ["dynamic computed config access is not statically verifiable"],
    );
    check(
      "dynamic computed config access fails closed",
      {
        "vitest.config.ts": [
          'const name = "mergeConfig";',
          'export default vite[name]({}, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
      },
      [],
      2,
      ["dynamic computed config access is not statically verifiable"],
    );
    check(
      "later root assignment fails closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          'cfg.root = "sub";',
          "export default cfg;",
        ].join("\n"),
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/a.test.ts": 'it("root", () => {});',
      },
      [],
      2,
      ["config assignments are not statically verifiable"],
    );
    check(
      "testTimeout update fails closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          "cfg.test.testTimeout--;",
          "export default cfg;",
        ].join("\n"),
        "test/a.test.ts": 'it("update", () => {});',
      },
      [],
      2,
      ["config updates are not statically verifiable"],
    );
    check(
      "merged Vite config is rejected even without a test block",
      {
        "vitest.config.ts": [
          'import { mergeConfig } from "vite";',
          'import viteConfig from "./vite.config";',
          'export default mergeConfig(viteConfig, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "vite.config.ts": "export default {};",
        "test/a.test.ts": 'it("root", () => {});',
      },
      [],
      2,
      ["config composition with mergeConfig is not statically verifiable"],
    );
    check(
      "test.root override fails closed",
      {
        "vitest.config.ts":
          'export default { test: { root: "sub", include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: "./setup.ts" } };',
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "setup.ts": "// no timeout",
        "sub/test/a.test.ts": 'it("uses setup config", () => {});',
        "sub/setup.ts": 'import { vi } from "vitest"; vi.setConfig({ testTimeout: 5000 });',
      },
      [],
      2,
      ["configured Vitest root must match the config package root"],
    );
    check(
      "config-level root spread fails closed",
      {
        "vitest.config.ts": [
          'const shared = { root: "sub" };',
          'export default { ...shared, test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
        ].join("\n"),
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "sub/test/a.test.ts": 'it("uses setup config", () => {});',
      },
      [],
      2,
      ["configured Vitest root must match the config package root"],
    );
    check(
      "computed config root keys fail closed",
      {
        "vitest.config.ts": [
          'const key = "root";',
          'export default { [key]: "sub", test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
        ].join("\n"),
        "test/a.test.ts": 'it("uses setup config", () => {});',
        "sub/test/a.test.ts": 'it("uses setup config", () => {});',
      },
      [],
      2,
      ["computed config option keys must be static"],
    );

    check(
      "a second Vitest config's includes are scanned",
      {
        "tier0/vitest.config.ts": [
          'import { fileURLToPath } from "node:url";',
          'import { dirname, resolve } from "node:path";',
          'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");',
          'export default { root: repoRoot, test: { include: ["tier0/**/*.test.ts"], setupFiles: ["./test/setup.ts"], testTimeout: 30_000 } };',
        ].join("\n"),
        "tier0/a.test.ts": 'it("tier0", () => {}, 5000);',
        "test/setup.ts": "// no timeout",
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      1,
      ["tier0/a.test.ts:1 (5000 ms)"],
    );
    check(
      "every inline project's includes are scanned",
      {
        "vitest.config.ts": [
          "export default { test: { projects: [",
          '  { test: { include: ["a/**/*.test.ts"], testTimeout: 30_000 } },',
          '  { test: { include: ["b/**/*.test.ts"], testTimeout: 30_000 } },',
          "] } };",
        ].join("\n"),
        "a/x.test.ts": 'it("a", () => {}, 5000);',
        "b/y.test.ts": 'it("b", () => {}, 6000);',
      },
      [],
      1,
      ["a/x.test.ts:1 (5000 ms)", "b/y.test.ts:1 (6000 ms)"],
    );
    check(
      "post-hoc test config assignment fails closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          'cfg.test.include = ["sub/**/*.test.ts"];',
          "export default cfg;",
        ].join("\n"),
        "test/ok.test.ts": 'it("ok", () => {});',
        "sub/b.test.ts": 'it("hidden", () => {}, 5000);',
      },
      [],
      2,
      ["config assignments are not statically verifiable"],
    );
    check(
      "deleting test config properties fails closed",
      {
        "vitest.config.ts": [
          'const cfg = { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
          "delete cfg.test.include;",
          "export default cfg;",
        ].join("\n"),
      },
      [],
      2,
      ["deleting config properties is not statically verifiable"],
    );
    for (const name of ["dir", "includeSource"]) {
      check(
        `test.${name} scope option fails closed`,
        {
          "vitest.config.ts": rootConfig(["test/**/*.test.ts"]).replace(
            "testTimeout: 30_000",
            `testTimeout: 30_000, ${name}: ["sub/**/*.ts"]`,
          ),
        },
        [],
        2,
        [`test.${name} scope is not statically supported`],
      );
    }
    check(
      "project config paths fail closed",
      {
        "vitest.config.ts": 'export default { test: { projects: ["./sub/project.ts"] } };',
        "sub/project.ts":
          'export default { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } };',
        "sub/test/b.test.ts": 'it("hidden", () => {}, 5000);',
      },
      [],
      2,
      ["test.projects must be inline objects with literal test blocks"],
    );
    for (const flag of [
      "--dir sub",
      "-r sub",
      "--workspace ./custom.workspace.ts",
      "--include sub/**/*.test.ts",
    ]) {
      check(
        `scope-changing Vitest CLI flag ${flag} fails closed`,
        {
          "package.json": JSON.stringify({ scripts: { test: `vitest run ${flag}` } }),
          "vitest.config.ts": rootConfig(["test/**/*.test.ts"]),
          "test/ok.test.ts": 'it("ok", () => {});',
        },
        [],
        2,
        ["package.json Vitest flags can override scanned scope or testTimeout"],
      );
    }
    check(
      "explicit Vite config without test block fails closed",
      {
        "package.json": JSON.stringify({
          scripts: { test: "vitest run --config web/vite.config.ts" },
        }),
        "vitest.config.ts": rootConfig(["test/**/*.test.ts"]),
        "test/ok.test.ts": 'it("ok", () => {});',
        "web/vite.config.ts": "export default { build: {} };",
      },
      [],
      2,
      ["explicit Vitest config has no literal test block"],
    );
    check(
      "optional mergeConfig invocation fails closed",
      {
        "vitest.config.ts": [
          'import * as vite from "vite";',
          'import base from "./base.config";',
          'export default vite?.mergeConfig(base, { test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "base.config.ts": 'export default { root: "sub" };',
        "test/a.test.ts": 'it("root", () => {});',
        "sub/test/hidden.test.ts": 'it("hidden", () => {}, 5000);',
      },
      [],
      2,
      ["config composition with mergeConfig is not statically verifiable"],
    );
    check(
      "namespaced defineConfig is statically accepted",
      {
        "vitest.config.ts": [
          'import * as v from "vitest/config";',
          'export default v.defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });',
        ].join("\n"),
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      0,
    );
    check(
      "plain Vite config composition remains outside Vitest scope",
      {
        "web/vite.config.ts": [
          'import { mergeConfig } from "vite";',
          "export default mergeConfig({ build: {} }, { build: { minify: true } });",
        ].join("\n"),
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      0,
    );
    check(
      "a vitest --config script target is scanned",
      {
        "package.json": JSON.stringify({ scripts: { odd: "vitest run --config config/odd.ts" } }),
        "config/odd.ts": rootConfig(["odd/**/*.test.ts"]),
        "odd/x.test.ts": 'it("odd", () => {}, 5000);',
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      1,
      ["odd/x.test.ts:1 (5000 ms)"],
    );
    check(
      "a nested package's config globs from its own root",
      {
        "web/package.json": "{}",
        "web/vite.config.ts": rootConfig(["src/**/*.test.ts"]),
        "web/src/x.test.ts": 'it("kit", () => {}, 5000);',
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      1,
      ["web/src/x.test.ts:1 (5000 ms)"],
    );
    check(
      "a plain Vite config without a test block is not a scope",
      {
        "web/vite.config.ts":
          'export default { build: { rollupOptions: { output: { manualChunks: [{ name: "admin", test: /admin/ }] } } } };',
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      0,
    );
    check(
      "a skipped Vite config with a foreign root fails closed",
      {
        "vite.config.ts": 'export default { root: "sub" };',
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      2,
      ["configured Vitest root must match the config package root"],
    );
    check(
      "a skipped Vite config with a package root passes",
      {
        "vite.config.ts": 'export default { root: "." };',
        "test/ok.test.ts": 'it("ok", () => {});',
      },
      [],
      0,
    );
    check("an include that matches no file fails closed", {}, [], 2, ["matches no file"]);
    for (const [name, config] of [
      ["a raised testTimeout", rootConfig(["test/**/*.test.ts"]).replace("30_000", "60_000")],
      ["a missing testTimeout", 'export default { test: { include: ["test/**/*.test.ts"] } };'],
    ]) {
      check(
        `${name} fails closed`,
        { "vitest.config.ts": config, "test/ok.test.ts": 'it("ok", () => {});' },
        [],
        2,
        ["testTimeout must be 30000"],
      );
    }

    check(
      "a pin with the wrong limit fails",
      { "test/a.test.ts": 'it("x", () => {}, 2000);' },
      ["| `test/a.test.ts` (1× 20 s) | 20 s | Bounds probe |"],
      1,
      ["ledger pins 1× 20 s but the file holds 1× 2 s"],
    );
    check(
      "a mixed pin with the wrong split fails",
      {
        "test/a.test.ts":
          'it("x", () => {}, 2000);\nit("y", () => {}, 2000);\nit("z", () => {}, 2000);',
      },
      ["| `test/a.test.ts` (1× 20 s, 2× 2 s) | 2–20 s | Bounds probes |"],
      1,
      ["ledger pins 1× 20 s, 2× 2 s but the file holds 3× 2 s"],
    );
    check(
      "decimal seconds and milliseconds normalize",
      { "test/a.test.ts": 'it("x", () => {}, 2500);\nit("y", () => {}, 500);' },
      ["| `test/a.test.ts` (1× 2.5 s, 1× 500 ms) | sub-3 s | Bounds probes |"],
      0,
    );
    check(
      "a pin on a file without a sub-default timeout fails",
      { "test/a.test.ts": 'it("x", () => {});' },
      ["| `test/a.test.ts` (1× 5 s) | 5 s | Bounded once |"],
      1,
      ["holds no sub-default test timeout"],
    );
    check(
      "a pin on a file outside the Vitest scope fails",
      { "test/a.test.ts": 'it("x", () => {});' },
      ["| `test/gone.test.ts` (1× 5 s) | 5 s | Renamed away |"],
      1,
      ["test/gone.test.ts: ledger pins 1× 5 s but the file is not in the Vitest scope"],
    );

    const probe = scanTestTimeouts(
      'it("a", () => {}, 5000);\ndescribe("s", { timeout: 6000 }, () => {});\nbeforeAll(() => {}, 7000);\n',
    );
    report(
      "scanTestTimeouts reports test and suite locations, not hooks",
      JSON.stringify(probe) ===
        JSON.stringify([
          { line: 1, value: 5000 },
          { line: 2, value: 6000 },
        ]),
      JSON.stringify(probe),
    );
  } finally {
    rmSync(suite, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(`timeout ledger selftest: ${failures.length} of ${cases} cases failed.`);
    return 1;
  }
  console.log(`timeout ledger selftest: ${cases} cases passed.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--selftest")) {
    console.error("Usage: node ci/check-test-timeout-ledger.mjs [--selftest]");
    process.exitCode = 2;
  } else if (process.argv[2] === "--selftest") {
    process.exitCode = await selftest();
  } else {
    process.exitCode = checkLedger(repoRoot);
  }
}
