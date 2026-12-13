import type { QueueMessage } from "./jobs/types";

export type Env = AgentEventsEnv & {
  APP_URL: string;
  SYNC_EVENT_QUEUE?: Pick<Queue<QueueMessage>, "send">;
  ASSETS?: Pick<Fetcher, "fetch">;
  // Worker Version metadata binding (`version_metadata`). Declared for the
  // staging and production web Workers and the staging jobs Worker; absent
  // locally, so `/up` carries no revision and log release fields stay null
  // there. `id` is the Version ID that `wrangler rollback` takes; `tag`
  // carries the deploy commit (src/release-tag.ts parses both tag shapes);
  // `timestamp` is the Version's upload time, read only by `/version`.
  CF_VERSION_METADATA?: Partial<Pick<WorkerVersionMetadata, "id" | "tag" | "timestamp">>;
  DISCORD_CLIENT_ID: string;
  DISCORD_GUILD_ID: string;
  LEADERBOARD_SYNC_ENABLED?: string;
  IGDB_GAMES_ENABLED?: string;
  GAME_REVIEWS_ENABLED?: string;
  DEALS_HUB_ENABLED?: string;
  GAMES_INDEX_ENABLED?: string;
  GAME_PRICES_ENABLED?: string;
  GAME_EXTRAS_ENABLED?: string;
  GAME_RANKS_ENABLED?: string;
  GDA_GLOBAL_RANK_ENABLED?: string;
  GDA_ENABLED?: string;
  GDA_API_URL?: string;
  GDA_API_KEY?: string;
  GAMES_FILTERS_ENABLED?: string;
  GAMES_COLLECTIONS_ENABLED?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  STEAM_LINKING_ENABLED?: string;
  STEAM_WEB_API_KEY?: string;
  ACCOUNT_GAME_LISTS_ENABLED?: string;
  ACCOUNT_PRICE_ALERTS_ENABLED?: string;
  ACCOUNT_GAME_RETENTION_ENABLED?: string;
  ALERT_STOP_SECRET?: string;
  PRICE_ALERT_MAILER?: Fetcher;
  DISCORD_INVITE_URL: string;
  RULES_LAST_UPDATED?: string;
  FAQ_LAST_REVIEWED?: string;
  DB?: { connectionString: string };
  // Secrets (wrangler secret put). The bot token must belong to the same Discord application as
  // DISCORD_CLIENT_ID: Discord only lets an application's own bot add a member with that
  // application's guilds.join token.
  DISCORD_CLIENT_SECRET: string;
  DISCORD_BOT_TOKEN: string;
  SESSION_SECRET: string;
  DATABASE_URL?: string;
  BOT_DB?: { connectionString: string };
  BOT_DATABASE_URL?: string;
  DISCORD_MODERATOR_ROLE_IDS?: string;
  QA_AUTH_TOKEN?: string;
  STAGING_VOICE_MOVE_ENABLED?: string;
  STAGING_VOICE_MOVE_MEMBER_ID?: string;
  STAGING_VOICE_MOVE_CHANNEL_IDS?: string;
  OPS_CONTROL_TOKEN?: string;
  QUEUE_RECONCILE_PREVIEW_ENABLED?: string;
  QUEUE_RECONCILE_OPERATOR_ID?: string;
  SOURCE_EVIDENCE_VERIFIER_ENABLED?: string;
  SOURCE_EVIDENCE_VERIFIER_TOKEN?: string;
  SOURCE_EVIDENCE_VERIFIER_INCIDENT_ID?: string;
  SOURCE_EVIDENCE_VERIFIER_ISSUED_AT?: string;
  SOURCE_EVIDENCE_VERIFIER_EXPIRES_AT?: string;
  KIT_ROUTE_ADMIN_SOURCE_EVIDENCE?: string;
  INTERNAL_ACTION_QUEUE?: Queue<QueueMessage>;
  CSP_REPORT_SAMPLE_RATE?: string;
  FEATURED_IMAGE_HOSTS?: string;
  FREEZE_BANNER_ENABLED?: string;
  FREEZE_BANNER_DATES?: string;
  KIT_PARITY_FIXTURE_MEMBER_BOARD?: string;
  KIT_PARITY_FIXTURE_EVENT_DETAIL?: string;
  KIT_PARITY_FIXTURE_JOIN?: string;
  KIT_PARITY_FIXTURE_ADMIN_DASHBOARD?: string;
  KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE?: string;
  SSR_CAPTURE_FIXTURE?: string;
  KIT_ROUTE_ARCHIVE?: string;
  KIT_ROUTE_STATIC?: string;
  KIT_ROUTE_EVENTS?: string;
  KIT_ROUTE_HOME?: string;
  KIT_ROUTE_JOIN?: string;
  KIT_ROUTE_EMBER_PAGES?: string;
  KIT_ROUTE_MEMBERS_NOT_FOUND?: string;
  DISCORD_LIVE_SOCKET_ENABLED?: string;
  KIT_ROUTE_AUTH?: string;
  KIT_ROUTE_FEEDS?: string;
  KIT_ROUTE_STATIC_TEXT?: string;
  KIT_ROUTE_EVENT_JSON?: string;
  KIT_ROUTE_PUBLIC_API?: string;
  KIT_ROUTE_HOTZONE_SIGNAL?: string;
  KIT_ROUTE_MCP?: string;
  KIT_ROUTE_EVENT_WRITES?: string;
  KIT_ROUTE_EVENT_MARKDOWN?: string;
  KIT_ROUTE_SEO?: string;
  KIT_ROUTE_SECURITY_TXT?: string;
  KIT_ROUTE_ADMIN?: string;
  KIT_ROUTE_ADMIN_QUEUE_PREVIEW?: string;
  KIT_ROUTE_PROFILE_WRITES?: string;
  KIT_ROUTE_ADMIN_QUEUE_REDISPATCH?: string;
  KIT_ROUTE_OPS?: string;
  KIT_ROUTE_AGENT_EVENTS?: string;
  WEBMCP_PILOT_ENABLED?: string;
  E2E_PUBLIC_READ_BUDGET?: string;
};

export type JobsEnv = Env & {
  SYNC_EVENT_QUEUE: Queue<QueueMessage>;
  INTERNAL_ACTION_QUEUE: Queue<QueueMessage>;
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
  BOT_ENDPOINT_URL?: string;
  BOT_KEY_ID?: string;
  BOT_SHARED_SECRET?: string;
  DEALS_PRODUCT_MAP?: string;
  IMPACT_ACCOUNT_SID?: string;
  IMPACT_AUTH_TOKEN?: string;
  IMPACT_HUMBLE_CATALOG_ID?: string;
  IMPACT_HUMBLE_CAMPAIGN_ID?: string;
  TWO_GAME_FEED_URL?: string;
};

export type Session = {
  id: string;
  username: string;
  avatar: string | null;
  member: boolean;
  moderator: boolean;
};

export type HeaderSession = Pick<Session, "username" | "member">;

export type AgentEventsEnv = {
  AGENT_DB?: { connectionString: string };
  BOT_ENDPOINT_URL?: string;
  BOT_KEY_ID?: string;
  BOT_SHARED_SECRET?: string;
  AGENT_EVENTS_ENABLED?: string;
  AGENT_EVENTS_CALLER_AGENT_ID?: string;
  AGENT_EVENTS_GUILD_ID?: string;
  AGENT_EVENTS_PRODUCTION_GUILD_ID?: string;
  AGENT_EVENTS_ROUTE_PER_MINUTE?: string;
};
