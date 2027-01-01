import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
const aboutEdge = runbook.split("\n## About edge cache\n")[1]?.split("\n## ")[0] ?? "";
const acceptance = aboutEdge.match(/^For acceptance, [\s\S]+?(?=\n\n)/m)?.[0] ?? "";

describe("About edge cache acceptance runbook", () => {
  it("keeps Cloudflare deploy credentials out of candidate dependency install and build", () => {
    expect(acceptance).toMatch(
      /run `make deps` and `npm --prefix web run build` on the exact\s+candidate commit in an environment without Cloudflare deploy credentials\./,
    );
  });

  it("loads Cloudflare deploy credentials only for the verified deploy step", () => {
    expect(acceptance).toMatch(
      /without Cloudflare deploy credentials\.\s+Load (?:those|Cloudflare deploy) credentials only for the verified deploy step\./,
    );
  });
});
