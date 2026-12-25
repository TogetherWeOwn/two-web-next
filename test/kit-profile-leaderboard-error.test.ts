import { parseFragment } from "parse5";
import { describe, expect, it } from "vitest";
import {
  PROFILE_ERROR_IDS,
  PROFILE_FIELD_IDS,
  profileFieldForErrorKey,
} from "../src/profiles/presentation";
import { renderProfile } from "./helpers/profile-view";
import type { MemberView } from "../src/profiles/store";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";

const LEADERBOARD_ERROR = "Choose whether to appear on the member leaderboard.";

const MEMBER: MemberView = {
  id: "100000000000000001",
  username: "alice",
  avatar: null,
  bio: "Alice bio",
  games: ["Chess"],
  timezone: "Europe/London",
  leaderboardOptOut: false,
};

const baseProps = (overrides: Record<string, unknown> = {}) => ({
  member: MEMBER,
  stats: null,
  isOwner: true,
  isModerator: false,
  appUrl: "https://next.example.test",
  joinResult: null,
  ...overrides,
});

describe("leaderboard_opt_out error key maps to the switch control", () => {
  it("resolves to the leaderboard field instead of staying global", () => {
    expect(profileFieldForErrorKey("leaderboard_opt_out")).toBe("leaderboard_opt_out");
    expect(PROFILE_FIELD_IDS.leaderboard_opt_out).toBe("profile-leaderboard-opt-out");
    expect(PROFILE_ERROR_IDS.leaderboard_opt_out).toBe("profile-leaderboard-opt-out-error");
  });
});

const kitLeaderboardError = (html: string) => {
  const nodes = elements(parseFragment(html));
  const error = nodes.find((node) => attr(node, "id") === "profile-leaderboard-opt-out-error");
  const checkbox = nodes.find((node) => attr(node, "id") === "profile-leaderboard-opt-out");
  if (!error || !checkbox) throw new Error("Expected the leaderboard checkbox and its error");
  expect(error.tagName).toBe("p");
  expect(attr(error, "class")?.split(/\s+/)).toContain("error");
  expect(textOf(error)).toBe(LEADERBOARD_ERROR);
  expect(attr(checkbox, "type")).toBe("checkbox");
  return { checkbox, nodes };
};

describe("Svelte ProfileView renders the leaderboard error", () => {
  it("links the summary to the switch with aria wiring and keeps the submitted choice", () => {
    const html = renderProfile(
      baseProps({
        errors: { leaderboard_opt_out: LEADERBOARD_ERROR },
        values: { bio: "", games_text: "", timezone: "", leaderboard_opt_out: true },
      }),
    );
    const { checkbox, nodes } = kitLeaderboardError(html);
    expect(html).toContain('data-testid="profile-error"');
    expect(html).toContain('href="#profile-leaderboard-opt-out"');
    expect(attr(checkbox, "aria-invalid")).toBe("true");
    expect(attr(checkbox, "aria-describedby")?.split(/\s+/)).toEqual([
      "profile-leaderboard-privacy-help",
      "profile-leaderboard-opt-out-error",
    ]);
    expect(nodes.some((node) => attr(node, "id") === "profile-leaderboard-privacy-help")).toBe(
      true,
    );
    expect(attr(checkbox, "checked")).toBeDefined();
  });

  it("keeps the switch unticked when the submitted choice was false", () => {
    const html = renderProfile(
      baseProps({
        errors: { leaderboard_opt_out: LEADERBOARD_ERROR },
        values: { bio: "", games_text: "", timezone: "", leaderboard_opt_out: false },
      }),
    );
    const { checkbox } = kitLeaderboardError(html);
    expect(attr(checkbox, "checked")).toBeUndefined();
  });

  it("escapes a hostile leaderboard error instead of interpreting it", () => {
    const html = renderProfile(
      baseProps({
        errors: { leaderboard_opt_out: "<script>alert(1)</script>" },
        values: { bio: "", games_text: "", timezone: "", leaderboard_opt_out: false },
      }),
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
  });
});
