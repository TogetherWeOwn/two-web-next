import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { POLICY_FILE, POLICY_VERSION } from "../src/privacy";
import { POLICY_MARKDOWN } from "../src/privacy-content";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string): string => readFileSync(resolve(root, file), "utf8");

function deletionSection(markdown: string): string {
  const start = markdown.indexOf("## 8. Deleting your data");
  const end = markdown.indexOf("## 9. Changes to this policy");
  expect(start, "policy needs a deletion section").toBeGreaterThanOrEqual(0);
  expect(end, "policy needs a Changes section after deletion").toBeGreaterThan(start);
  return markdown.slice(start, end);
}

describe("deletion-exception inventory", () => {
  it("names what website and bot deletion each cover", () => {
    const deletion = deletionSection(POLICY_MARKDOWN);
    expect(deletion).toContain(
      "Website deletion covers your member profile, event responses, sessions, latest sign-in date, join attempts, preferences, linked account details, game lists, editions saved to your account and price alerts.",
    );
    expect(deletion).toContain(
      "Bot deletion covers your activity, scores, room and lobby records, music and preferences in that server.",
    );
  });

  it("names the records that deletion can leave behind", () => {
    expect(deletionSection(POLICY_MARKDOWN)).toContain(
      "we may keep separate safety, access, authorship, accounting and technical records where allowed for the purposes above. Restricted backup copies can remain until they rotate out.",
    );
    expect(POLICY_MARKDOWN).toContain("can remain until a later request clears them");
  });

  it("promises no immediate erasure of either further trace", () => {
    const deletion = deletionSection(POLICY_MARKDOWN);
    expect(deletion).not.toMatch(/immediat/i);
    expect(deletion).not.toMatch(/at once/);
    expect(deletion).not.toMatch(/within five|exactly five|five-minute.*delet/i);
    expect(deletion).not.toMatch(/guarantee/i);
  });

  it("classifies creator IDs as identifying data with row-scoped retention", () => {
    const docs = read("docs/member-erasure.md");
    const bullet = docs.slice(docs.indexOf("events.created_by"));
    const block = bullet.slice(0, bullet.indexOf("\n- ", 1));
    expect(block).toMatch(/identifying data/);
    expect(block).not.toMatch(/not member data/i);
    expect(block).toMatch(/as long as its content row does/);
    expect(block).not.toMatch(/indefinite|permanent/i);
  });

  it("describes lazy cleanup including the refused-path prune", () => {
    const docs = read("docs/member-erasure.md");
    expect(docs).toMatch(/age cutoff, not a physical\s+deletion deadline/);
    expect(docs).toMatch(/exact-five-minute deletion guarantee/);
    expect(docs).toMatch(/after every verdict, admitted or refused/);
    expect(docs).not.toMatch(/only for admitted\s+requests/);
    expect(docs).not.toMatch(/triggers no cleanup/);
  });

  it("ships as a new numbered version with priors preserved and the bundle regenerated", () => {
    expect(POLICY_VERSION).toBe(20);
    expect(POLICY_FILE).toBe("content/privacy-policy-v20.md");
    for (const prior of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
      expect(
        existsSync(resolve(root, `content/privacy-policy-v${prior}.md`)),
        `prior policy version v${prior} must stay in history`,
      ).toBe(true);
    expect(POLICY_MARKDOWN).toBe(read(POLICY_FILE));
  });
});
