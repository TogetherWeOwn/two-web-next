/**
 * Host-approved group openings for one Game Data API game, in the feed shape `groupOpening`
 * parses. Nothing publishes them yet: the bot's group posts carry no game, platform or host
 * approval. Until a source exists, every game page lists no group.
 */
export const readGroupFeed = async (_gameId: string): Promise<unknown> => ({ data: [] });
