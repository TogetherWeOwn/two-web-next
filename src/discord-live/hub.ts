import { DurableObject } from "cloudflare:workers";
import {
  CLIENT_HEADER,
  decodeFeed,
  DROPPED_MS,
  factsFor,
  FEED_PATH,
  type Freshness,
  freshness,
  FROZEN_MS,
  type LiveFacts,
  type LiveFeed,
  VIEWER_HEADER,
} from "./feed";
import { verifyFeed } from "./signature";

export type LiveHubEnv = {
  DISCORD_GUILD_ID: string;
  BOT_KEY_ID?: string;
  BOT_SHARED_SECRET?: string;
};

/**
 * `rev` changes when anything this viewer may see changes, and `eventsRev` when
 * an event does. Neither says what changed.
 */
export type LiveReading = { rev: string; eventsRev: string } & (
  | { facts: LiveFacts; freshness: Freshness; ageMs: number }
  | { facts: null }
);

const MAX_SOCKETS = 2_000;
/** A household or an office shares one address, so this is far above one person's tabs. */
const MAX_SOCKETS_PER_CLIENT = 50;

/**
 * Holds the bot's latest picture of the server and tells open pages when their
 * part of it changed.
 *
 * The picture stays in memory only: it says who is in which room, and storage
 * would keep a month of history. A restart loses it and the bot's next post,
 * at most ten seconds later, brings it back.
 */
export class LiveHub extends DurableObject<LiveHubEnv> {
  private latest: { feed: LiveFeed; receivedAt: number } | undefined;
  /** Moves on when the site itself changes something, such as an RSVP. */
  private siteChanges = Date.now();
  /** Keeps a viewer from testing guesses about a room against `rev`. */
  private readonly salt = crypto.randomUUID();
  private timers: ReturnType<typeof setTimeout>[] = [];

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === FEED_PATH) return this.receive(request);
    const client = request.headers.get(CLIENT_HEADER) ?? "anon";
    // A refused page checks for itself every 15 to 30 seconds instead.
    if (
      this.ctx.getWebSockets().length >= MAX_SOCKETS ||
      this.ctx.getWebSockets(client).length >= MAX_SOCKETS_PER_CLIENT
    )
      return new Response(null, { status: 429 });
    const { 0: page, 1: server } = new WebSocketPair();
    const viewerId = request.headers.get(VIEWER_HEADER);
    server.serializeAttachment(viewerId);
    this.ctx.acceptWebSocket(server, [client]);
    await this.tell([server]);
    return new Response(null, { status: 101, webSocket: page });
  }

  /** Called for each page that shows live data. */
  async read(viewerId: string | null): Promise<LiveReading> {
    const ageMs = this.latest ? Date.now() - this.latest.receivedAt : DROPPED_MS;
    const state = freshness(ageMs);
    const facts = this.latest && state ? factsFor(this.latest.feed, viewerId) : null;
    const eventsRev = await this.revision([facts?.scheduledEvents, this.siteChanges]);
    const rev = await this.revision([facts, state === "frozen", eventsRev]);
    return facts && state
      ? { rev, eventsRev, facts, freshness: state, ageMs }
      : { rev, eventsRev, facts: null };
  }

  /** The site changed something that open pages show. */
  async siteChanged(): Promise<void> {
    this.siteChanges += 1;
    await this.tell(this.ctx.getWebSockets());
  }

  private async receive(request: Request): Promise<Response> {
    const { BOT_KEY_ID: keyId, BOT_SHARED_SECRET: secret, DISCORD_GUILD_ID: guildId } = this.env;
    if (!keyId || !secret) return new Response(null, { status: 503 });
    const verified = await verifyFeed(request, { keyId, secret });
    if (verified.status !== 200) return new Response(null, { status: verified.status });
    const feed = decodeFeed(verified.bytes, guildId);
    if (!feed) return new Response(null, { status: 400 });
    // A post that was overtaken, or sent again by someone else, changes nothing.
    if (this.latest && feed.seq <= this.latest.feed.seq) return new Response(null, { status: 204 });
    this.latest = { feed, receivedAt: Date.now() };
    for (const timer of this.timers) clearTimeout(timer);
    // The waiting timers also keep this object, and so the picture, in memory.
    this.timers = [FROZEN_MS, DROPPED_MS].map((delay) =>
      setTimeout(() => void this.tell(this.ctx.getWebSockets()), delay),
    );
    await this.tell(this.ctx.getWebSockets());
    return new Response(null, { status: 204 });
  }

  private async tell(sockets: WebSocket[]): Promise<void> {
    const messages = new Map<string | null, string>();
    for (const socket of sockets) {
      const viewerId = socket.deserializeAttachment() as string | null;
      let message = messages.get(viewerId);
      if (message === undefined) {
        const reading = await this.read(viewerId);
        message = JSON.stringify({ rev: reading.rev, ageMs: reading.facts && reading.ageMs });
        messages.set(viewerId, message);
      }
      try {
        socket.send(message);
      } catch {
        socket.close(1011);
      }
    }
  }

  private async revision(shown: unknown): Promise<string> {
    const text = new TextEncoder().encode(`${this.salt}${JSON.stringify(shown)}`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", text));
    return btoa(String.fromCharCode(...digest.subarray(0, 12)));
  }
}
