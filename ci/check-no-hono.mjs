import { parse } from "@babel/parser";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function importsFramework(node) {
  if (!node || typeof node !== "object") return false;
  const source =
    node.type === "ImportDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration" ||
    node.type === "TSImportType" ||
    node.type === "ImportExpression"
      ? node.source
      : node.type === "TSExternalModuleReference"
        ? node.expression
        : node.type === "CallExpression" &&
            (node.callee.type === "Import" || node.callee.name === "require")
          ? node.arguments[0]
          : null;
  const name = source?.type === "TemplateLiteral" ? source.quasis[0].value.cooked : source?.value;
  if (typeof name === "string" && /^(?:hono(?:$|\/)|@hono\/)/.test(name)) return true;
  return Object.entries(node).some(([key, value]) => key !== "loc" && importsFramework(value));
}

export function assertNoHono(root) {
  const read = (file) => readFileSync(resolve(root, file), "utf8");
  for (const file of [
    "package.json",
    "package-lock.json",
    "web/package.json",
    "web/package-lock.json",
  ]) {
    if (read(file).includes("hono")) throw new Error(`${file} contains a retired dependency`);
  }
  for (const file of globSync("src/**/*.{js,mjs,cjs,ts,tsx,mts,cts,jsx}", { cwd: root })) {
    const ast = parse(read(file), {
      sourceType: "unambiguous",
      plugins: [
        ["typescript", { dts: file.endsWith(".d.ts") }],
        ...(file.endsWith("x") ? ["jsx"] : []),
      ],
      attachComment: false,
      createImportExpressions: true,
    });
    if (importsFramework(ast.program)) throw new Error(`${file} imports the retired router`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertNoHono(process.cwd());
  console.log("Kit routing guard passed");
}
