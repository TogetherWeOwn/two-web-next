import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const PROTOCOL_MARKERS = [
  "livewire/update",
  "wire:model",
  "wire:click",
  "wire:loading",
  "wire:target",
  "wire:key",
  "wire:init",
  "livewire.js",
  "@livewire",
  "Livewire::",
  "livewire/livewire",
];

const SCAN_DIRS = ["src", "test", "public"];

describe("no Livewire wire-protocol dependency", () => {
  it("finds no wire-protocol markers in shipped code, binders or tests", () => {
    const hits: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const marker of PROTOCOL_MARKERS) {
        let out = "";
        try {
          out = execFileSync(
            "grep",
            [
              "-r",
              "--include=*.ts",
              "--include=*.tsx",
              "--include=*.js",
              "-l",
              "--exclude=islands-no-livewire.test.ts",
              marker,
              dir,
            ],
            {
              encoding: "utf8",
            },
          ).trim();
        } catch {
          out = "";
        }
        if (out) hits.push(`${dir}: ${marker} in ${out.split("\n").join(", ")}`);
      }
    }
    expect(hits, "Livewire wire-protocol markers must not exist on Workers").toEqual([]);
  });

  it("documents the allowed legacy vocabulary", () => {
    expect(PROTOCOL_MARKERS.length).toBeGreaterThan(5);
  });
});
