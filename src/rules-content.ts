import { rulesLastUpdated } from "./rules-last-updated";

export const RULES_INTRO =
  "Five rules that keep the lobby a place people come back to. Short on purpose — if anything is unclear, ask in Discord before you assume.";

export const RULES: Array<[title: string, body: string, id: string]> = [
  [
    "18+ only",
    "Together We Own is an adult gaming community. If you are under 18, this is not your lobby yet.",
    "rule-adults-only",
  ],
  [
    "Respect the room",
    "No harassment, hate, or punching down. Argue about games all you like; never about people.",
    "rule-respect",
  ],
  [
    "Voice-first",
    "The community lives in voice. Turn up, say hello, and come back — that is the whole membership path.",
    "rule-voice",
  ],
  [
    "Play fair",
    "No cheating, exploits, or griefing. Do not spoil the game for the people you share it with.",
    "rule-fair-play",
  ],
  [
    "Moderators have the last word",
    "If a moderator asks you to stop, stop. Appeals happen in private, not in the lobby.",
    "rule-moderators",
  ],
];

export type RulesPageData = {
  appUrl: string;
  rules: typeof RULES;
  lastUpdated: ReturnType<typeof rulesLastUpdated>;
};

export function rulesPageData(appUrl: string, raw: string | undefined): RulesPageData {
  return { appUrl, rules: RULES, lastUpdated: rulesLastUpdated(raw) };
}
