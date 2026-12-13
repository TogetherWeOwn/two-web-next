import { utcToWall, wallToUtc } from "./validation";

export type PreciseWall = { minute: string; subMinuteMs: number };

export function utcToPreciseWall(instant: Date, timezone: string): PreciseWall {
  return {
    minute: utcToWall(instant, timezone),
    subMinuteMs: instant.getUTCSeconds() * 1000 + instant.getUTCMilliseconds(),
  };
}

export function preciseWallToUtc(wall: PreciseWall, timezone: string): Date {
  const minute = wallToUtc(wall.minute, timezone, "earlier");
  return new Date(minute.getTime() + wall.subMinuteMs);
}
