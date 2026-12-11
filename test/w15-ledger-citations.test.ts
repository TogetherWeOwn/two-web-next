import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
const lineCount = (rel: string): number => {
  const text = read(rel);
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
};

const LEDGER = "docs/w15-events-acceptance-ledger.md";

function currentHeadRefs(doc: string): {
  refs: { path: string; spec: string }[];
  unresolved: string[];
} {
  const refs: { path: string; spec: string }[] = [];
  const unresolved: string[] = [];
  const historical = (line: string, end: number): boolean =>
    / at (`?[0-9a-f]{7,40}`?|that revision)(?![0-9a-z])/.test(line.slice(end, end + 30));
  let lineNo = 0;
  for (const line of doc.split("\n")) {
    lineNo += 1;
    let anchor: string | null = null;
    for (const m of line.matchAll(/`([^`]*)`/g)) {
      const tok = m[1]!;
      const end = m.index! + m[0].length;
      const full = tok.match(
        /^(src|test|e2e)\/([A-Za-z0-9_.\-/]+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/,
      );
      if (full) {
        const path = `${full[1]}/${full[2]}`;
        if (full[1] !== "src") anchor = path;
        if (!historical(line, end)) refs.push({ path, spec: full[3]! });
        continue;
      }
      const file = tok.match(/^(src|test|e2e)\/([A-Za-z0-9_.\-/]+)$/);
      if (file) {
        if (file[1] !== "src") anchor = `${file[1]}/${file[2]}`;
        continue;
      }
      const bare = tok.match(/^:(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/);
      if (bare) {
        if (historical(line, end)) continue;
        if (anchor) refs.push({ path: anchor, spec: bare[1]! });
        else unresolved.push(`line ${lineNo} :${bare[1]}`);
        continue;
      }
    }
  }
  return { refs, unresolved };
}

describe("w15 acceptance-ledger citations resolve within EOF", () => {
  it("every current-head src/test/e2e range ends at or before the file's last line", () => {
    const doc = read(LEDGER);
    const { refs, unresolved } = currentHeadRefs(doc);
    expect(unresolved, `ledger has unanchored bare refs:\n${unresolved.join("\n")}`).toEqual([]);
    expect(refs.length, "ledger must keep current-head citations to guard").toBeGreaterThan(150);
    const dangling: string[] = [];
    for (const { path, spec } of refs) {
      const total = lineCount(path);
      for (const part of spec.split(",")) {
        const end = part.includes("-") ? Number(part.split("-")[1]) : Number(part);
        if (end > total) dangling.push(`${path}:${spec} (part ${part}, file has ${total} lines)`);
      }
    }
    expect(dangling, `ledger cites past EOF:\n${dangling.join("\n")}`).toEqual([]);
  });
});

describe("w15 acceptance-ledger lifecycle row", () => {
  it("points refused cancel/reopen at the store-event-writes implementations", () => {
    const doc = read(LEDGER);
    const row = doc.split("\n").find((line) => line.includes("EventLifecycleTest.php"));
    expect(row, "ledger keeps the EventLifecycleTest row").toBeDefined();
    expect(row!, "no lifecycle citation may dangle past the store barrel").not.toMatch(
      /src\/admin\/store\.ts:\d+/,
    );
    expect(row!).toContain("src/admin/store-event-writes.ts:561-619");
    expect(row!).toContain("src/admin/store-event-writes.ts:622-673");
    const writes = read("src/admin/store-event-writes.ts").split("\n");
    const transitionStart = writes.findIndex((line) =>
      line.includes("export async function transitionEvent"),
    );
    const rsvpStart = writes.findIndex((line) =>
      line.includes("export async function setRsvpOpen"),
    );
    expect(transitionStart, "transitionEvent declaration exists").toBeGreaterThanOrEqual(0);
    expect(rsvpStart, "setRsvpOpen declaration exists").toBeGreaterThanOrEqual(0);
    expect(writes.slice(transitionStart, transitionStart + 57).join("\n")).toContain(
      "nextStatus(from, to)",
    );
    expect(writes.slice(rsvpStart, rsvpStart + 51).join("\n")).toContain(
      "Only published events that have not ended can pause or reopen RSVPs.",
    );
  });
});

describe("w15 acceptance-ledger EventGoneTest row", () => {
  it("pins each cited range at an it() block so within-EOF drift fails", () => {
    const doc = read(LEDGER);
    const row = doc.split("\n").find((line) => line.includes("EventGoneTest.php"));
    expect(row, "ledger keeps the EventGoneTest row").toBeDefined();
    expect(row!).toContain("test/event-gone-surfaces.test.ts:145-244");
    for (const sub of [
      ":145-171",
      ":173-178",
      ":180-193",
      ":195-204",
      ":206-216",
      ":218-224",
      ":226-233",
      ":235-244",
    ]) {
      expect(row!, `gone row must cite ${sub}`).toContain(sub);
    }
    const lines = read("test/event-gone-surfaces.test.ts").split("\n");
    for (const start of [145, 173, 180, 195, 206, 218, 226, 235]) {
      expect(
        lines[start - 1],
        `gone row range starting :${start}- must open an it() block`,
      ).toContain("it(");
    }
  });
});

describe("w15 acceptance-ledger A2 row", () => {
  it("cites the occupied-seat capacity error where it now lives", () => {
    const doc = read(LEDGER);
    const row = doc.split("\n").find((line) => line.startsWith("| A2 "));
    expect(row, "ledger keeps the A2 row").toBeDefined();
    const cited = row!.match(/src\/admin\/store-event-writes\.ts:(\d+(?:-\d+)?)/);
    expect(cited, "A2 row must cite the occupied-seat error range").not.toBeNull();
    const parts = cited![1]!.split("-").map(Number);
    const start = parts[0]!;
    const end = parts[1] ?? start;
    const lines = read("src/admin/store-event-writes.ts").split("\n");
    expect(end <= lines.length, "A2 citation must resolve within EOF").toBe(true);
    const block = lines.slice(start - 1, end).join("\n");
    expect(block, "A2 citation must hold the occupied-seat error").toContain("Occupied seats:");
  });
});
