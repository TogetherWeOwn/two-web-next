import { describe, expect, it } from "vitest";
import { resolveKitProfile } from "../src/profiles/kit";
import { renderProfile } from "./helpers/profile-view";
import type { MemberStats } from "../src/profiles/stats";
import { createMemoryProfileStore, type MemberView } from "../src/profiles/store";

const APP_URL = "https://next.example.test";
const PRIVATE_SESSION_MARKER = "viewer-session-secret-must-not-render";

function expectBrandImage(head: string) {
  const contents = (property: string) =>
    [...head.matchAll(/<meta\s+[^>]*>/g)]
      .map(([tag]) => tag)
      .filter((tag) => tag.includes(`property="${property}"`))
      .map((tag) => tag.match(/content="([^"]*)"/)?.[1]);
  expect(contents("og:image")).toEqual(["https://next.example.test/og-1200x630.png"]);
  expect(contents("og:image:alt")).toEqual(["Together We Own community logo"]);
}

const member: MemberView = {
  id: "100000000000000101",
  username: "Public Member",
  avatar: "avataroutputcanary",
  bio: "Member bio",
  games: ["Chess", "Go"],
  timezone: "Europe/London",
  joinedAt: new Date("2024-06-15T00:00:00Z"),
  leaderboardOptOut: true,
};
function expectVisibleProfile(html: string) {
  const text = (value: string | undefined) => value?.replace(/\s+/g, " ").trim() ?? "";
  const capture = (pattern: RegExp) => {
    const match = html.match(pattern);
    expect(match, pattern.source).not.toBeNull();
    return text(match?.[1]);
  };
  const games = [...html.matchAll(/<div data-testid="profile-games">([\s\S]*?)<\/div>/g)];
  expect(games).toHaveLength(1);
  const gameNames = [...(games[0]?.[1] ?? "").matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((match) =>
    text(match[1]),
  );
  expect(gameNames).toHaveLength(member.games.length);
  const avatar = html.match(/<span data-testid="profile-avatar"[^>]*>([\s\S]*?)<\/span>/);
  expect(avatar).not.toBeNull();
  const image = avatar?.[1]?.match(/<img src="([^"]+)"/);
  expect(image).not.toBeNull();
  expect([
    text(image?.[1]),
    capture(/data-testid="profile-name"[^>]*>([\s\S]*?)<\/h1>/),
    capture(/data-testid="profile-handle"[^>]*>([\s\S]*?)<\/p>/),
    capture(/data-testid="profile-bio"[^>]*>([\s\S]*?)<\/p>/),
    gameNames.join(" "),
    capture(/data-testid="profile-timezone"[^>]*>([\s\S]*?)<\/p>/),
    capture(/data-testid="profile-joined"[^>]*>([\s\S]*?)<\/p>/),
  ]).toEqual([
    "https://cdn.discordapp.com/avatars/100000000000000101/avataroutputcanary.png?size=128",
    "Public Member",
    "@Public Member",
    "Member bio",
    "Chess Go",
    "Timezone: Europe/London",
    "Joined June 2024",
  ]);
}

function leaksViewerIdentity(html: string): boolean {
  return html.includes(PRIVATE_SESSION_MARKER);
}

describe("Kit authenticated public-member profile output", () => {
  it.each([
    { optedOut: false, founding: true, visible: true },
    { optedOut: false, founding: false, visible: true },
    { optedOut: true, founding: true, visible: false },
  ])(
    "renders only visible voice seeding stats (opt-out $optedOut, founding $founding)",
    async ({ optedOut, founding, visible }) => {
      const stats: MemberStats = {
        joinedAt: null,
        tenureDays: null,
        rankKey: null,
        isCurrentMember: true,
        milestones: [],
        milestonesTruncated: false,
        voiceSeeding: { roomsSparked: 0, streakDays: 1, isFoundingRegular: founding },
      };
      const outcome = await resolveKitProfile(
        {
          session: {
            status: "authenticated",
            session: {
              userId: "100000000000000202",
              username: "Another member",
              avatar: null,
              member: true,
              moderator: false,
            },
          },
          requestedId: member.id,
          joinResult: null,
        },
        {
          store: createMemoryProfileStore([{ ...member, leaderboardOptOut: optedOut }]),
          stats: async () => stats,
        },
      );
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") return;
      expect(Boolean(outcome.stats?.voiceSeeding)).toBe(visible);
      const html = renderProfile({ ...outcome, appUrl: APP_URL });
      const grid = html.match(/<dl class="profile-stats-grid[^"]*">([\s\S]*?)<\/dl>/)?.[1];
      expect(grid).toBeDefined();
      expect(html).toContain('name="robots" content="noindex, nofollow"');
      expect(/<dt>Rooms Sparked<\/dt>\s*<dd>0<\/dd>/.test(grid ?? "")).toBe(visible);
      expect(/<dt>Lobby Starter streak<\/dt>\s*<dd>1 day<\/dd>/.test(grid ?? "")).toBe(visible);
      expect(grid?.includes("Founding Regular")).toBe(visible && founding);
    },
  );

  it("shows public fields without exposing opt-out or viewer identity", async () => {
    const viewerId = "100000000000000202";
    const session = {
      status: "authenticated" as const,
      session: {
        userId: viewerId,
        username: PRIVATE_SESSION_MARKER,
        avatar: null,
        member: true,
        moderator: true,
        token: "credential-canary",
      },
    };
    const outcome = await resolveKitProfile(
      { session, requestedId: member.id, joinResult: null },
      { store: createMemoryProfileStore([member]) },
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;
    expect(outcome).toMatchObject({
      member,
      stats: null,
      isOwner: false,
      isModerator: true,
      joinResult: null,
    });
    expect(outcome).not.toHaveProperty("session");
    expect(JSON.stringify(outcome)).not.toContain(viewerId);
    expect(JSON.stringify(outcome)).not.toContain(PRIVATE_SESSION_MARKER);
    expect(JSON.stringify(outcome)).not.toContain("credential-canary");

    const html = renderProfile({ ...outcome, appUrl: APP_URL });
    expectBrandImage(html);
    expectVisibleProfile(html);
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).toContain('action="/logout"');
    expect(html).toContain('data-testid="profile-admin-link"');
    expect(html).not.toContain("Edit your profile");
    expect(html).not.toContain("leaderboard_opt_out");
    expect(html).not.toContain("Hide me from the member leaderboard");
    expect(html).not.toContain(viewerId);
    expect(leaksViewerIdentity(html)).toBe(false);
  });

  it("keeps the authenticated owner's private edit controls", async () => {
    const session = {
      status: "authenticated" as const,
      session: {
        userId: member.id,
        username: PRIVATE_SESSION_MARKER,
        avatar: null,
        member: true,
        moderator: false,
      },
    };
    const outcome = await resolveKitProfile(
      { session, requestedId: member.id, joinResult: null },
      { store: createMemoryProfileStore([member]) },
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;
    expect(outcome.isOwner).toBe(true);
    expect(outcome.isModerator).toBe(false);

    const html = renderProfile({ ...outcome, appUrl: APP_URL });
    expectBrandImage(html);
    expectVisibleProfile(html);
    expect(html).toContain('data-testid="profile-form"');
    expect(html).toContain("Edit your profile");
    expect(html).toMatch(/<input[^>]*name="leaderboard_opt_out"[^>]*checked/);
    expect(leaksViewerIdentity(html)).toBe(false);
  });
});
