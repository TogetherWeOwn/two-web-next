import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { renderProfile } from "./helpers/profile-view";
import type { MemberView } from "../src/profiles/store";
import type { MemberStats } from "../src/profiles/stats";

const member: MemberView = {
  id: "100000000000000001",
  username: "Player <script>",
  avatar: null,
  bio: "A bio <b>with markup</b>",
  games: ["Chess", "Go <script>"],
  timezone: "Europe/London",
  joinedAt: new Date("2024-06-15T00:00:00Z"),
};
const stats: MemberStats = {
  rankKey: "member",
  joinedAt: new Date("2025-01-01T00:00:00Z"),
  tenureDays: 0,
  isCurrentMember: true,
  milestonesTruncated: false,
  milestones: [],
};
const render = (overrides = {}) =>
  renderProfile({
    member,
    isOwner: true,
    appUrl: "https://next.example.test",
    ...overrides,
  });

describe("member profile base theme", () => {
  it("loads the base tokens and profile-only layout on the profile shell", () => {
    const html = render();
    expect(html).toMatch(/class="base-theme profile-theme[^"]*" data-theme="profile"/);
    expect(html).toContain('rel="stylesheet" href="/theme.css"');
    expect(html).toContain('rel="stylesheet" href="/profile-theme.css"');
  });

  it("groups identity, about and games while escaping every member value", () => {
    const html = render();
    expect(html).toMatch(/class="profile-player[^"]*" aria-labelledby="member-heading"/);
    expect(html).toContain('aria-labelledby="profile-about-heading"');
    expect(html).toContain('aria-labelledby="profile-games-heading"');
    expect(html).toContain("Player &lt;script>");
    expect(html).toContain("A bio &lt;b>with markup&lt;/b>");
    expect(html).toContain("Go &lt;script>");
    expect(html).not.toContain("<b>with markup</b>");
    expect(html).not.toContain("<script>");
  });

  it("carries sign-out for everyone and the moderator admin shortcut only when asked", () => {
    const member = render();
    expect(member).toContain(
      '<form method="post" action="/logout" data-testid="profile-signout"><button type="submit" class="link">Sign out</button></form>',
    );
    expect(member).not.toContain('data-testid="profile-admin-link"');
    expect(member).not.toContain('href="/admin"');
    expect(render({ isModerator: false })).not.toContain('href="/admin"');
    const moderator = render({ isModerator: true });
    expect(moderator).toContain(
      'href="/admin" data-testid="profile-admin-link">Moderator admin</a>',
    );
    expect(moderator).toContain('action="/logout"');
    const other = render({ isOwner: false, isModerator: true });
    expect(other).toContain('data-testid="profile-admin-link"');
    expect(other).toContain('data-testid="profile-signout"');
  });

  it("keeps optional stats absent rather than fabricating empty tiles", () => {
    const html = render();
    expect(html).not.toContain('data-testid="profile-stats"');
    expect(html).not.toContain('data-testid="profile-rank"');
    expect(html).toContain("Joined June 2024");
  });

  describe("owner-aware empty states", () => {
    const blank = { ...member, bio: null, games: [], timezone: null };

    it("greets a brand-new owner with the room-to-grow panel and a link to the editor", () => {
      const html = render({ member: blank });
      expect(html).toContain('data-testid="profile-new-member"');
      expect(html).not.toMatch(/data-testid="profile-new-member"[^>]*hidden/);
      expect(html).toContain("Your profile has room to grow.");
      expect(html).toContain(
        "Add a bio, a few games and your timezone so people know when to find you.",
      );
      expect(html).toContain(
        '<a class="btn" href="#edit-heading" data-testid="profile-new-member-cta">Add profile details</a>',
      );
      expect(html).toContain("New here. More soon.");
      expect(html).toContain("Add the games you keep coming back to.");
      expect(html).toContain(
        '<p data-testid="profile-timezone">Timezone: Add yours so people know when you are around.</p>',
      );
      expect(html).not.toContain("No bio yet.");
      expect(html).not.toContain("No games listed yet.");
    });

    it("keeps the panel out of view once the owner has filled anything in", () => {
      for (const filled of [{ bio: "Hi" }, { games: ["Go"] }, { timezone: "UTC" }]) {
        expect(render({ member: { ...blank, ...filled } })).toMatch(
          /data-testid="profile-new-member" hidden/,
        );
      }
    });

    it("names what a partly filled owner profile is missing", () => {
      const html = render({ member: { ...blank, games: ["Go"] } });
      expect(html).toContain("You have not added a bio yet.");
      expect(html).not.toContain("New here. More soon.");
      expect(html).toContain("Timezone: Add yours so people know when you are around.");
    });

    it("tells visitors what is missing without addressing them or showing owner controls", () => {
      const fresh = render({ member: blank, isOwner: false });
      expect(fresh).toContain("New here. More soon.");
      expect(fresh).toContain("No games listed yet.");
      expect(fresh).toContain('<p data-testid="profile-timezone">Timezone: Not listed yet.</p>');
      expect(fresh).not.toContain('data-testid="profile-new-member"');
      expect(fresh).not.toContain("Add profile details");
      const partial = render({ member: { ...blank, games: ["Go"] }, isOwner: false });
      expect(partial).toContain("Player &lt;script> has not added a bio yet.");
      expect(partial).not.toContain("You have not added");
    });
  });

  it("renders real stat tiles including zero tenure and milestone count without duplicate fallback fields", () => {
    const html = render({ stats });
    expect(html).toContain('<dl class="profile-stats-grid');
    expect(html).toContain("<dt>Tenure</dt> <dd>0 days</dd>");
    expect(html).toContain("<dt>Milestones</dt> <dd>0</dd>");
    expect(html).toContain("No milestones yet.");
    expect(html.match(/data-testid="profile-rank"/g)).toHaveLength(1);
    expect(html.match(/data-testid="profile-joined"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="profile-rank">Member</dd>');
  });

  it("shows the @handle, an always-on From Discord chip and a two-character fallback", () => {
    const html = render();
    expect(html).toContain('data-testid="profile-handle">@Player &lt;script></p>');
    expect(html).toContain('data-testid="profile-provenance"');
    expect(render({ stats })).toContain("From Discord");
    expect(html).toMatch(/class="avatar-initial[^"]*">PL<\/span>/);
    expect(render({ member: { ...member, username: "x" } })).toMatch(
      /class="avatar-initial[^"]*">X<\/span>/,
    );
    expect(render({ member: { ...member, username: "😀😀😀" } })).toMatch(
      /class="avatar-initial[^"]*">😀😀<\/span>/,
    );
    expect(render({ member: { ...member, username: "" } })).toMatch(
      /class="avatar-initial[^"]*">\?<\/span>/,
    );
  });

  it("keeps the plain form, trap, labels, island focus targets and owner-only editing", () => {
    const html = render();
    expect(html).toContain('method="post" action="/members/100000000000000001"');
    expect(html).toContain('name="_method" value="PATCH"');
    for (const field of ["bio", "games_text", "timezone", "website", "formOpenedAt"])
      expect(html).toContain(`name="${field}"`);
    expect(html).toMatch(/<label[^>]*>Bio\s+<textarea/);
    expect(html).toMatch(/<label[^>]*>Games \(one per line\)\s+<textarea/);
    expect(html).toMatch(/<label[^>]*>Timezone\s+<input/);
    expect(html).toContain('id="edit-heading" tabindex="-1"');
    expect(html).toContain('data-island="member-profile"');
    expect(render({ isOwner: false })).not.toContain('data-testid="profile-form"');
  });

  it("preserves join confirmation and its reinvite action inside the themed shell", () => {
    const html = render({ joinResult: "already_member" });
    expect(html).toContain('class="notice" role="status" data-testid="join-result"');
    expect(html).toContain('href="/discord" data-testid="reinvite-link"');
    expect(html.indexOf('data-testid="join-result"')).toBeLessThan(
      html.indexOf('data-testid="profile-view"'),
    );
  });

  it("keeps accessible server errors and submitted values", () => {
    const html = render({
      errors: { timezone: "Choose a valid timezone" },
      values: { bio: "New <bio>", games_text: "Chess\nGo", timezone: "Invalid/Zone" },
    });
    expect(html).toContain('<div role="alert" tabindex="-1" data-testid="profile-error"><ul>');
    expect(html).toContain("New &lt;bio>");
    expect(html).toContain('value="Invalid/Zone"');
  });

  it("keeps styling external, compact and responsive for dynamic island lists/notices", () => {
    const css = readFileSync(new URL("../public/profile-theme.css", import.meta.url), "utf8");
    expect(css.length).toBeLessThan(8500);
    expect(css).toContain("@media (max-width: 48rem)");
    expect(css).toContain("@media (max-width: 30rem)");
    expect(css).toContain("grid-template-columns: 1fr");
    expect(css).toContain("[data-testid='profile-games'] li");
    expect(css).toContain("[role='alert']");
    expect(css).toContain("[role='status']");
    expect(css).toContain("[hidden] { display: none; }");
    expect(css).not.toMatch(/@import|https:\/\//);
    expect(render()).not.toMatch(/<style|\sstyle=/);
  });
});
