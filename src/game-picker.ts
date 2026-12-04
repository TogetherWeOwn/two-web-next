import { CROSSPLAY_GAMES, formatPool } from "./crossplay";

export const GAME_PICKER_PATH = "/tools/game-picker";
export const GAME_PICKER_TITLE = "Game Picker";
export const GAME_PICKER_DESCRIPTION =
  "Find a multiplayer game your group can play together. Pick for PC or crossplay across PS5, Xbox Series X|S, and PC.";

export const GAME_PICKER_PLATFORMS = [
  { value: "crossplay", label: "Crossplay (PS5 · Xbox · PC)" },
  { value: "pc", label: "PC" },
] as const;
export const GAME_PICKER_SIZES = ["2", "3", "4", "5", "6", "7", "8"] as const;

export function gamePicker(params: URLSearchParams) {
  const platformParam = params.get("platforms");
  const sizeParam = params.get("size");
  const slug = params.get("game");
  const submitted = platformParam !== null || sizeParam !== null || slug !== null;
  const platform = GAME_PICKER_PLATFORMS.find(({ value }) => value === platformParam);
  const size = GAME_PICKER_SIZES.find((value) => value === sizeParam);
  const filters = { platforms: platform?.value ?? "crossplay", size: size ?? "4" };

  if (!platform || !size) return { submitted, filters, pick: null };

  const matches = CROSSPLAY_GAMES.flatMap((game) => {
    if (game.maxSquad < Number(size)) return [];
    const pools = game.pools.filter(
      ({ platforms }) =>
        platforms.includes("pc") &&
        (platform.value === "pc" || (platforms.includes("ps5") && platforms.includes("xbox"))),
    );
    if (pools.length === 0) return [];
    return [{ ...game, compatiblePools: pools.map(formatPool).join(" / ") }];
  });
  const index = slug === null ? 0 : matches.findIndex((game) => game.slug === slug);
  const game = matches[index];
  if (!game) return { submitted, filters, pick: null };

  const hrefFor = (value: string) =>
    `${GAME_PICKER_PATH}?${new URLSearchParams({ ...filters, game: value })}#picker-result`;
  const next = matches[(index + 1) % matches.length];
  return {
    submitted,
    filters,
    pick: {
      title: game.title,
      activity: game.activity,
      maxSquad: game.maxSquad,
      party: game.compatiblePools,
      note: game.note,
      sources: game.sources,
      href: hrefFor(game.slug),
      nextHref: next && next !== game ? hrefFor(next.slug) : null,
    },
  };
}
