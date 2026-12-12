export const normalizeGameName = (name: string): string => name.trim().toLowerCase();

export function findSharedGames(memberGames: string[], viewerGames: string[]): string[] {
  const viewer = new Set(viewerGames.map(normalizeGameName));
  return memberGames.filter((game) => viewer.has(normalizeGameName(game)));
}
