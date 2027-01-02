export const PROFILE_FIELD_IDS = {
  bio: "profile-bio",
  games_text: "profile-games-text",
  timezone: "profile-timezone",
  leaderboard_opt_out: "profile-leaderboard-opt-out",
} as const;
type ProfileField = keyof typeof PROFILE_FIELD_IDS;
export const PROFILE_ERROR_IDS: Record<ProfileField, string> = {
  bio: "profile-bio-error",
  games_text: "profile-games-text-error",
  timezone: "profile-timezone-error",
  leaderboard_opt_out: "profile-leaderboard-opt-out-error",
};
export const LEADERBOARD_HINT =
  "Ticking this hides you from the member list and the leaderboards here, and from the leaderboards on Discord. Unticking clears only this choice. You may still be hidden if you hid yourself on Discord, opted out of analytics there, or a moderator hid you at your request. A saved change normally reaches Discord within about 10 minutes and can take longer.";
export const PROFILE_TIMEZONE_HELP_ID = "profile-timezone-help";
export const profileFieldForErrorKey = (key: string): ProfileField | null =>
  key === "bio"
    ? "bio"
    : key === "games" || key === "games_text"
      ? "games_text"
      : key === "timezone"
        ? "timezone"
        : key === "leaderboard_opt_out"
          ? "leaderboard_opt_out"
          : null;
export const statsLabel = (key: string) =>
  key.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
export const profileInitials = (username: string) =>
  [...username].slice(0, 2).join("").toUpperCase() || "?";
export const statsDate = (date: Date) =>
  date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

export const PROFILE_SHARE_DESCRIPTION = "A member of Together We Own.";

export type ProfileFormValues = {
  bio: string;
  games_text: string;
  timezone: string;
  leaderboard_opt_out: boolean;
};
