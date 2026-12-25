import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertNoHono } from "../ci/check-no-hono.mjs";

it("rejects framework dependencies and imports even when they are type-only", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-imports-"));
  try {
    mkdirSync(join(root, "web"));
    mkdirSync(join(root, "src/http"), { recursive: true });
    const files = [
      "package.json",
      "package-lock.json",
      "web/package.json",
      "web/package-lock.json",
    ];
    const write = (file: string, value: string) => writeFileSync(join(root, file), value);
    for (const file of files) write(file, "{}");
    const path = "src/http/example.ts";
    write(path, '// historical: import { Hono } from "hono";\nexport const label = "hono";');
    assertNoHono(root);
    for (const file of files) {
      write(file, JSON.stringify({ dependencies: { hono: "1" } }));
      expect(() => assertNoHono(root)).toThrow(file);
      write(file, "{}");
    }
    for (const source of [
      'import "hono";',
      'import type { Context } from "hono";',
      'export * from "hono/cookie";',
      'type Handler = import("hono").Handler;',
      'const router = require("hono");',
      'const adapter = import("@hono/node-server");',
    ]) {
      write(path, source);
      expect(() => assertNoHono(root), source).toThrow(path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
