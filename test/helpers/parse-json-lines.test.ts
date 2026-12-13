import { describe, expect, it } from "vitest";
import { parseJsonLines } from "./parse-json-lines";

describe("parseJsonLines", () => {
  it("splits a valid JSON line from a non-JSON single-string line", () => {
    const raw = '{"event":"scheduled.failing"}';
    const { parsed, skipped } = parseJsonLines([[raw], ["not json at all"]]);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({ raw, value: { event: "scheduled.failing" } });
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.raw).toBe("not json at all");
  });

  it("reports a non-string single-arg call as skipped", () => {
    const { parsed, skipped } = parseJsonLines([[42]]);

    expect(parsed).toEqual([]);
    expect(skipped).toHaveLength(1);
  });

  it("ignores multi-arg plain-text calls", () => {
    const { parsed, skipped } = parseJsonLines([
      ["agent-events failed", { exception: "some-name" }],
    ]);

    expect(parsed).toEqual([]);
    expect(skipped).toEqual([]);
  });
});
