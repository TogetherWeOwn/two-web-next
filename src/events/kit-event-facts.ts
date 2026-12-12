export interface KitEventFact {
  key: "Host" | "Game";
  value: string;
}

export function kitEventFacts(model: {
  organizerName: string | null;
  game: string | null;
}): KitEventFact[] {
  const facts: KitEventFact[] = [];
  const host = model.organizerName?.trim();
  if (host) facts.push({ key: "Host", value: host });
  const game = model.game?.trim();
  if (game) facts.push({ key: "Game", value: game });
  return facts;
}
