import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  isAwaitExpression,
  isCallExpression,
  isClassDeclaration,
  isExpressionStatement,
  isFunctionDeclaration,
  isMethodDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isVariableDeclaration,
  isVoidExpression,
} from "typescript/unstable/ast/is";
import { type Node, SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
import { API, SymbolFlags } from "typescript/unstable/sync";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

/**
 * The only calls that may drop an answer, each checked against what its callee returns.
 * An entry covers one call in one caller, with every argument. It fails once that call moves,
 * changes or goes away. Whitespace and trailing commas do not count as a change.
 */
const REVIEWED = [
  {
    caller: "src/auth/routes.ts completeDiscordLogin",
    callee: "src/http/login-session.ts issueLoginSession",
    call: `issueLoginSession(
      { request, env, requestId, appendCookie },
      store,
      {
        userId: user.id,
        username: user.global_name ?? user.username,
        avatar: user.avatar,
        member,
        moderator,
      },
      unanswered ? null : member,
    )`,
    why: "false leaves out the status cookie. The session is stored and its cookie is set by then.",
  },
  {
    caller: "src/auth/qa-login.ts fetchKitQaLogin",
    callee: "src/http/login-session.ts issueLoginSession",
    call: `issueLoginSession(
      {
        request: body.request,
        env,
        requestId: id,
        appendCookie: (line) => headers.append("set-cookie", line),
      },
      await storeForEnv(env),
      qaSession(fixture),
    )`,
    why: "false skips only the optional status cookie. A failed session write throws before QA login can return 204.",
  },
  {
    caller: "src/join/route-callback.ts createDiscordJoinCallback",
    callee: "src/join/route-callback.ts issueSession",
    call: `issueSession(io, store, {
      userId: user.id,
      username: user.global_name ?? user.username,
      avatar: user.avatar,
      member: true,
      moderator,
    })`,
    why: "The same answer as issueLoginSession, which is the default for this parameter.",
  },
  {
    caller: "src/steam/handler.ts handleSteamRequest",
    callee: "src/steam/store.ts complete",
    call: "store.complete(memberId, hash, null)",
    why: "A null Steam ID only spends the request. false means none was live, and the member is told the link was cancelled either way.",
  },
  {
    caller: "src/events/sync.ts enqueueEventSync",
    callee: "src/jobs/worker.ts enqueueSyncEvent",
    call: "enqueueSyncEvent(env, message)",
    why: "false means no lease was acquired, so this call queued nothing. That does not prove another dispatch will deliver. The event is already committed, and the ten-minute reconcile dispatches published and cancelled events that are still unsynced. The error caught below the call relies on the same recovery.",
  },
];

/** The call's tokens. The scanner alone cannot read templates, regexes or comments: compare as is. */
function tokensOf(call: string): string {
  if (/[`/]/.test(call)) return call;
  const scanner = createScanner(true, undefined, call);
  const tokens: string[] = [];
  while (scanner.scan() !== SyntaxKind.EndOfFile) {
    const token = scanner.getTokenText();
    if (/^[)}]$/.test(token) && tokens.at(-1) === ",") tokens.pop();
    tokens.push(token);
  }
  return tokens.join(" ");
}

const unwrap = (node: Node): Node =>
  isParenthesizedExpression(node) || isVoidExpression(node) ? unwrap(node.expression) : node;

/**
 * Calls whose answer says whether data was stored or accepted: an awaited boolean, or a value
 * with a `persisted` flag. Dropping the answer reports success for a write that did not happen.
 */
function ignoredOutcomes(root: string) {
  const config = join(root, "tsconfig.json");
  const api = new API({ cwd: root });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const { program, checker } = snapshot.getProject(config)!;
    const found: { caller: string; callee: string; call: string; line: number }[] = [];
    for (const name of program.getSourceFileNames()) {
      if (!name.startsWith(`${root}/src/`)) continue;
      const source = program.getSourceFile(name)!;
      const calls: { value: Node; call: Node; target: Node; owner: string }[] = [];
      const visit = (node: Node, owners: string[]): void => {
        if (isExpressionStatement(node)) {
          const value = unwrap(node.expression);
          const call = isAwaitExpression(value) ? unwrap(value.expression) : value;
          if (isCallExpression(call)) {
            const { expression } = call;
            const target = isPropertyAccessExpression(expression) ? expression.name : expression;
            calls.push({ value, call, target, owner: owners.join(".") });
          }
        }
        const named =
          isClassDeclaration(node) ||
          isFunctionDeclaration(node) ||
          isMethodDeclaration(node) ||
          (isVariableDeclaration(node) && /=>|\bfunction\b/.test(node.getText(source)));
        const inside = named && node.name ? [...owners, node.name.getText(source)] : owners;
        node.forEachChild((child) => visit(child, inside));
      };
      source.forEachChild((node) => visit(node, []));
      const types = checker.getTypeAtLocation(calls.map(({ value }) => value));
      calls.forEach(({ value, call, target, owner }, index) => {
        const type = types[index];
        const variants = type?.isUnionType() ? type.getTypes() : type ? [type] : [];
        const outcome =
          type &&
          (variants.some((variant) => checker.getPropertyOfType(variant, "persisted")) ||
            (isAwaitExpression(value) && /\bboolean\b/.test(checker.typeToString(type))));
        if (!outcome) return;
        let symbol = checker.getSymbolAtLocation(target);
        if (symbol && symbol.flags & SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const declared = symbol?.declarations[0]?.path.slice(root.length + 1);
        found.push({
          caller: `${name.slice(root.length + 1)} ${owner}`,
          callee: `${declared} ${symbol?.name}`,
          call: call.getText(source),
          line: source.text.slice(0, call.getStart(source)).split("\n").length,
        });
      });
    }
    return found;
  } finally {
    api.close();
  }
}

it("reads every answer that says whether data was stored", { timeout: 120_000 }, () => {
  const unused = [...REVIEWED];
  const ignored = ignoredOutcomes(root).filter(({ caller, callee, call }) => {
    const index = unused.findIndex(
      (entry) =>
        entry.caller === caller &&
        entry.callee === callee &&
        tokensOf(entry.call) === tokensOf(call),
    );
    if (index !== -1) unused.splice(index, 1);
    return index === -1;
  });
  expect(
    { ignored, unused },
    "ignored: the call reports whether the write happened and nothing reads it. Branch on the answer " +
      "before you report success. unused: no call matches this entry of REVIEWED any more, so delete it",
  ).toEqual({ ignored: [], unused: [] });
});

it("finds an unread answer in every form, and leaves read ones alone", () => {
  const ignored = [
    ["save", "await save()"],
    ["save", "await (save())"],
    ["save", "(await save())"],
    ["save", "void await save()"],
    ["maybe", "await maybe()"],
    ["flagged", "await flagged()"],
    ["either", "await either()"],
    ["flaggedNow", "flaggedNow()"],
  ];
  const read = ["if (!(await save())) throw new Error()", "await nothing()", "await count()"];
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ignored-outcomes-")));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "ESNext", types: [] },
        include: ["src"],
      }),
    );
    writeFileSync(
      join(cwd, "src/fixture.ts"),
      `declare function save(): Promise<boolean>;
      declare function maybe(): Promise<boolean | undefined>;
      declare function flagged(): Promise<{ persisted: boolean }>;
      declare function either(): Promise<{ persisted: true } | { error: string }>;
      declare function flaggedNow(): { persisted: boolean };
      declare function nothing(): Promise<void>;
      declare function count(): Promise<number>;
      export async function caller() {
        ${[...ignored.map(([, line]) => line), ...read].join(";\n        ")};
      }\n`,
    );
    expect(ignoredOutcomes(cwd).map(({ caller, callee, call }) => [caller, callee, call])).toEqual(
      ignored.map(([name]) => ["src/fixture.ts caller", `src/fixture.ts ${name}`, `${name}()`]),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
