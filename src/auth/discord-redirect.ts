import { safeNext } from "../join/service";

export function discordRedirectLocation(rawNext: string | undefined): string {
  const next = safeNext(rawNext);
  return next ? `/auth/discord?${new URLSearchParams({ next })}` : "/auth/discord";
}
