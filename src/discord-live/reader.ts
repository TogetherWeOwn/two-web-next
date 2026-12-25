import { exceptionClass } from "../alerts";
import type { Env } from "../env";
import type { LiveHub, LiveReading } from "./hub";

export type LiveEnv = Pick<Env, "DISCORD_GUILD_ID" | "LIVE_HUB">;

/** A page or a write never waits longer than this for the hub. */
const HUB_TIMEOUT_MS = 1_000;

/** Null while this Worker has no `LIVE_HUB` binding, which is how live data is switched off. */
export function liveHub(env: LiveEnv): DurableObjectStub<LiveHub> | null {
  return env.LIVE_HUB && env.DISCORD_GUILD_ID ? env.LIVE_HUB.getByName(env.DISCORD_GUILD_ID) : null;
}

async function ask<T>(answer: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("LiveHubTimeout")), HUB_TIMEOUT_MS);
  });
  try {
    return await Promise.race([answer, deadline]);
  } catch (error) {
    console.warn("Live hub did not answer.", { exception: exceptionClass(error) });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What this viewer may know right now. Read it before the page's other data:
 * the page then never claims to be newer than what it shows.
 *
 * Null means live data is switched off. `facts: null` means the bot or the hub
 * is down, and the page should say so.
 */
export async function readLive(env: LiveEnv, viewerId: string | null): Promise<LiveReading | null> {
  const hub = liveHub(env);
  if (!hub) return null;
  const reading = await ask(hub.read(viewerId) as Promise<LiveReading>);
  return reading ?? { rev: "", eventsRev: "", facts: null };
}

/** Tell open pages that the site changed something they show, such as a going count. */
export async function announceSiteChange(env: LiveEnv): Promise<void> {
  const hub = liveHub(env);
  if (hub) await ask(hub.siteChanged());
}

/** The Discord ID that live data may be personalised for. Only members have one. */
export function liveViewer(locals: unknown): string | null {
  const session = (locals as { session?: { userId: string; member: boolean } | null } | undefined)
    ?.session;
  return session?.member ? session.userId : null;
}

/** One event's counts, as `/events.json` gives them to people who are signed in. */
export type GoingRow = {
  event_key: string;
  going_count: number;
  going_occupancy: number;
  capacity: number | null;
};

/** What `LiveFeed.svelte` needs to keep the page current. */
export function livePage(live: LiveReading | null, going?: GoingRow) {
  return live && { rev: live.rev, ageMs: live.facts && live.ageMs, going };
}
