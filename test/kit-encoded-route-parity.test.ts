import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { discordWidgetHealth, discordWidgetUrl } from "../src/discord-widget";
import type { Env } from "../src/env";
import * as reads from "../src/events/reads";
import { fetchPublicFallback } from "../src/kit-public-fallback";
import { QA_HEADER, STAGING_APP_URL } from "../src/qa";
import { memberProtectedBoundaries, ROUTE_MANIFEST } from "../src/route-ownership";
import { createMemorySessionStore } from "../src/sessions";
import { calendarRow } from "./helpers/ics-wire-fixture";
import { cookieFor, env, EVENT_KEY, MEMBER, MODERATOR, SUBJECT } from "./helpers/member-data";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

type KitManifest = {
  routes: Array<{ id: string }>;
};

const LITERAL_ONLY_ROUTES: Readonly<Record<string, string>> = {
  "/deals": "Catalog route rejects percent-encoded paths",
  "/deals.md": "Catalog Markdown route rejects percent-encoded paths",
  "/games": "Catalog index route rejects percent-encoded paths",
  "/games/[slug]": "Catalog game route rejects percent-encoded paths",
  "/games/[slug].md": "Catalog game Markdown route rejects percent-encoded paths",
  "/games/[slug]/share.png": "Catalog share card rejects percent-encoded paths",
  "/game-reviews/[slug]": "Catalog review API rejects percent-encoded paths",
  "/game-reviews/[slug]/form": "Catalog review form rejects percent-encoded paths",
  "/game-reviews/[slug]/reports": "Catalog review report API rejects percent-encoded paths",
  "/igdb-images/[size]/[filename]": "Immutable IGDB image proxy rejects percent-encoded paths",
  "/mcp": "Kit passes /m%63p to handleMcp where the MCP transport enforces /mcp",
};

type Role = "guest" | "member" | "moderator";

interface ParityCase {
  id: string;
  method: string;
  plain: string;
  encoded: string;
  expectedStatus: number;
  role?: Role;
  staging?: boolean;
  loopback?: boolean;
  headers?: Record<string, string>;
  body?: string;
  flags?: Partial<Env>;
  checkCrossOrigin?: boolean;
  skipLocationMatch?: boolean;
}

const UUID = "00000000-0000-4000-8000-000000000001";
const ALERT_SECRET = "s".repeat(32);
const QA_TOKEN = "synthetic-qa-proof-token-32-bytes";
const OPS_TOKEN = "o".repeat(32);
const STEAM_FLAGS: Partial<Env> = {
  STEAM_LINKING_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  STEAM_WEB_API_KEY: "fixture-key",
};
const REVIEW_FLAGS: Partial<Env> = {
  GAME_REVIEWS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
};
const OPERATOR_FLAGS: Partial<Env> = {
  QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
  QUEUE_RECONCILE_OPERATOR_ID: MODERATOR.userId,
  OPS_CONTROL_TOKEN: OPS_TOKEN,
  SOURCE_EVIDENCE_VERIFIER_ENABLED: "true",
};

const PARITY_CASES: readonly ParityCase[] = [
  { id: "/", method: "GET", plain: "/", encoded: "/", expectedStatus: 200 },
  { id: "/about", method: "GET", plain: "/about", encoded: "/%61bout", expectedStatus: 200 },
  {
    id: "/about.md",
    method: "GET",
    plain: "/about.md",
    encoded: "/about%2Emd",
    expectedStatus: 200,
  },
  {
    id: "/account/games",
    method: "POST",
    plain: "/account/games",
    encoded: "/account/%67ames",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "game=alpha&list=wishlist",
    expectedStatus: 401,
    flags: STEAM_FLAGS,
    checkCrossOrigin: true,
  },
  { id: "/admin", method: "GET", plain: "/admin", encoded: "/%61dmin", expectedStatus: 302 },
  {
    id: "/admin",
    method: "GET",
    plain: "/admin",
    encoded: "/%61dmin",
    role: "member",
    expectedStatus: 403,
  },
  {
    id: "/admin",
    method: "GET",
    plain: "/admin",
    encoded: "/%61dmin",
    role: "moderator",
    expectedStatus: 200,
  },
  {
    id: "/admin/activity-log",
    method: "GET",
    plain: "/admin/activity-log",
    encoded: "/%61dmin/activity-log",
    expectedStatus: 302,
  },
  {
    id: "/admin/affiliate-programs",
    method: "GET",
    plain: "/admin/affiliate-programs",
    encoded: "/%61dmin/affiliate%2Dprograms",
    role: "moderator",
    expectedStatus: 503,
  },
  {
    id: "/admin/affiliate-programs/[store]",
    method: "PATCH",
    plain: "/admin/affiliate-programs/probe",
    encoded: "/admin/affiliate%2Dprograms/%70robe",
    role: "moderator",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Probe" }),
    expectedStatus: 503,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/attendance",
    method: "GET",
    plain: "/admin/attendance",
    encoded: "/%61dmin/attend%61nce",
    loopback: true,
    flags: { KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE: "true" },
    expectedStatus: 302,
  },
  {
    id: "/admin/events",
    method: "GET",
    plain: "/admin/events",
    encoded: "/%61dmin/events",
    expectedStatus: 302,
  },
  {
    id: "/admin/events",
    method: "POST",
    plain: "/admin/events",
    encoded: "/admin/ev%65nts",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]",
    method: "GET",
    plain: `/admin/events/${EVENT_KEY}`,
    encoded: `/%61dmin/events/${EVENT_KEY.replace("01", "%301")}`,
    expectedStatus: 302,
  },
  {
    id: "/admin/events/[key]",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}`,
    encoded: `/admin/ev%65nts/${EVENT_KEY}`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]/cancel",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}/cancel`,
    encoded: `/admin/events/${EVENT_KEY}/ca%6ecel`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]/duplicate",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}/duplicate`,
    encoded: `/admin/events/${EVENT_KEY}/%64uplicate`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]/edit",
    method: "GET",
    plain: "/admin/events/EVT1/edit",
    encoded: "/admin/events/EV%541/edit",
    role: "moderator",
    expectedStatus: 301,
  },
  {
    id: "/admin/events/[key]/publish",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}/publish`,
    encoded: `/admin/events/${EVENT_KEY}/pu%62lish`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]/rsvp-pause",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}/rsvp-pause`,
    encoded: `/admin/events/${EVENT_KEY}/rsvp%2dpause`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/[key]/rsvp-reopen",
    method: "POST",
    plain: `/admin/events/${EVENT_KEY}/rsvp-reopen`,
    encoded: `/admin/events/${EVENT_KEY}/rsvp%2dreopen`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/events/create",
    method: "GET",
    plain: "/admin/events/create",
    encoded: "/%61dmin/events/%63reate",
    role: "moderator",
    expectedStatus: 301,
  },
  {
    id: "/admin/events/new",
    method: "GET",
    plain: "/admin/events/new",
    encoded: "/%61dmin/events/%6eew",
    role: "moderator",
    expectedStatus: 200,
  },
  {
    id: "/admin/featured",
    method: "GET",
    plain: "/admin/featured",
    encoded: "/%61dmin/fea%74ured",
    expectedStatus: 302,
  },
  {
    id: "/admin/featured",
    method: "POST",
    plain: "/admin/featured",
    encoded: "/admin/fea%74ured",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/featured/[id]",
    method: "GET",
    plain: "/admin/featured/1",
    encoded: "/%61dmin/featured/%31",
    expectedStatus: 302,
  },
  {
    id: "/admin/featured/[id]/delete",
    method: "POST",
    plain: "/admin/featured/1/delete",
    encoded: "/admin/featured/%31/%64elete",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/featured/[id]/unpublish",
    method: "POST",
    plain: "/admin/featured/1/unpublish",
    encoded: "/admin/featured/%31/unpu%62lish",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/featured/new",
    method: "GET",
    plain: "/admin/featured/new",
    encoded: "/%61dmin/featured/%6eew",
    role: "moderator",
    expectedStatus: 200,
  },
  {
    id: "/admin/featured-contents",
    method: "GET",
    plain: "/admin/featured-contents",
    encoded: "/%61dmin/featured%2dcontents",
    role: "moderator",
    expectedStatus: 301,
  },
  {
    id: "/admin/featured-contents/[id]/edit",
    method: "GET",
    plain: "/admin/featured-contents/91/edit",
    encoded: "/%61dmin/featured-contents/%391/edit",
    role: "moderator",
    expectedStatus: 503,
  },
  {
    id: "/admin/featured-contents/create",
    method: "GET",
    plain: "/admin/featured-contents/create",
    encoded: "/%61dmin/featured-contents/%63reate",
    role: "moderator",
    expectedStatus: 301,
  },
  {
    id: "/admin/game-reviews",
    method: "GET",
    plain: "/admin/game-reviews",
    encoded: "/%61dmin/game%2dreviews",
    role: "moderator",
    flags: REVIEW_FLAGS,
    expectedStatus: 503,
  },
  {
    id: "/admin/game-reviews",
    method: "POST",
    plain: "/admin/game-reviews",
    encoded: "/%61dmin/game%2dreviews",
    role: "moderator",
    flags: REVIEW_FLAGS,
    headers: { "content-type": "application/json" },
    body: "{}",
    expectedStatus: 400,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/game-reviews/[id]",
    method: "POST",
    plain: `/admin/game-reviews/${UUID}`,
    encoded: `/%61dmin/game-reviews/${UUID.slice(0, -1)}%31`,
    role: "moderator",
    flags: REVIEW_FLAGS,
    headers: { "content-type": "application/json" },
    body: "{}",
    expectedStatus: 400,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/join-attempts",
    method: "GET",
    plain: "/admin/join-attempts",
    encoded: "/%61dmin/join%2dattempts",
    expectedStatus: 302,
  },
  {
    id: "/admin/join-attempts/[id]",
    method: "GET",
    plain: "/admin/join-attempts/1",
    encoded: "/%61dmin/join-attempts/%31",
    expectedStatus: 302,
  },
  {
    id: "/admin/ops-overrides",
    method: "GET",
    plain: "/admin/ops-overrides",
    encoded: "/%61dmin/ops%2doverrides",
    staging: true,
    flags: OPERATOR_FLAGS,
    expectedStatus: 401,
  },
  {
    id: "/admin/queue/failed/[id]/preview",
    method: "GET",
    plain: "/admin/queue/failed/1/preview",
    encoded: "/%61dmin/queue/failed/%31/pr%65view",
    staging: true,
    flags: OPERATOR_FLAGS,
    headers: { origin: STAGING_APP_URL },
    expectedStatus: 302,
  },
  {
    id: "/admin/queue/failed/[id]/redispatch",
    method: "POST",
    plain: "/admin/queue/failed/1/redispatch",
    encoded: "/%61dmin/queue/failed/%31/%72edispatch",
    staging: true,
    flags: OPERATOR_FLAGS,
    headers: { accept: "application/json" },
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/admin/queue/source-evidence/[id]",
    method: "GET",
    plain: "/admin/queue/source-evidence/1",
    encoded: "/admin/queue/source-evid%65nce/%31",
    staging: true,
    flags: OPERATOR_FLAGS,
    expectedStatus: 403,
  },
  {
    id: "/admin/reconciliation",
    method: "GET",
    plain: "/admin/reconciliation",
    encoded: "/%61dmin/recon%63iliation",
    loopback: true,
    flags: { KIT_PARITY_FIXTURE_ADMIN_DASHBOARD: "true" },
    expectedStatus: 302,
  },
  {
    id: "/admin/reconciliation/[key]",
    method: "GET",
    plain: `/admin/reconciliation/${EVENT_KEY}`,
    encoded: `/%61dmin/reconciliation/${EVENT_KEY.replace("01", "%301")}`,
    loopback: true,
    flags: { KIT_PARITY_FIXTURE_ADMIN_DASHBOARD: "true" },
    expectedStatus: 302,
  },
  {
    id: "/alerts/stop",
    method: "GET",
    plain: "/alerts/stop",
    encoded: "/alerts/%73top",
    flags: { ALERT_STOP_SECRET: ALERT_SECRET },
    expectedStatus: 200,
  },
  {
    id: "/alerts/stop",
    method: "POST",
    plain: "/alerts/stop",
    encoded: "/alerts/%73top",
    flags: { ALERT_STOP_SECRET: ALERT_SECRET },
    headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
    body: "t=bad",
    expectedStatus: 400,
    checkCrossOrigin: true,
  },
  {
    id: "/api/agent-events",
    method: "POST",
    plain: "/api/agent-events",
    encoded: "/%61pi/agent%2Devents",
    staging: true,
    flags: { AGENT_EVENTS_ENABLED: "true" },
    headers: { "content-type": "application/json" },
    body: "{}",
    expectedStatus: 503,
  },
  {
    id: "/api/public/community",
    method: "GET",
    plain: "/api/public/community",
    encoded: "/api/public/%63ommunity",
    expectedStatus: 200,
  },
  {
    id: "/api/public/events",
    method: "GET",
    plain: "/api/public/events",
    encoded: "/api/public/%65vents",
    expectedStatus: 503,
  },
  {
    id: "/api/public/events/[key]",
    method: "GET",
    plain: `/api/public/events/${EVENT_KEY}`,
    encoded: `/api/public/%65vents/${EVENT_KEY.replace("01", "%301")}`,
    expectedStatus: 503,
  },
  {
    id: "/api/public/join",
    method: "GET",
    plain: "/api/public/join",
    encoded: "/api/public/%6Aoin",
    expectedStatus: 200,
  },
  {
    id: "/auth/discord",
    method: "GET",
    plain: "/auth/discord",
    encoded: "/auth/dis%63ord",
    expectedStatus: 302,
    skipLocationMatch: true,
  },
  {
    id: "/auth/discord/callback",
    method: "GET",
    plain: "/auth/discord/callback",
    encoded: "/auth/discord/call%62ack",
    expectedStatus: 302,
  },
  {
    id: "/auth/discord/redirect",
    method: "GET",
    plain: "/auth/discord/redirect?next=%2Frules",
    encoded: "/auth/%64iscord/redirect?next=%2Frules",
    expectedStatus: 302,
  },
  {
    id: "/auth/qa/[identity]",
    method: "POST",
    plain: "/auth/qa/qa-member",
    encoded: "/auth/%71a/qa%2Dmember",
    staging: true,
    flags: { QA_AUTH_TOKEN: QA_TOKEN },
    headers: { [QA_HEADER]: QA_TOKEN },
    expectedStatus: 204,
    checkCrossOrigin: true,
  },
  {
    id: "/auth/recover",
    method: "GET",
    plain: "/auth/recover",
    encoded: "/auth/re%63over",
    expectedStatus: 200,
  },
  {
    id: "/auth/status",
    method: "GET",
    plain: "/auth/status",
    encoded: "/auth/%73tatus",
    expectedStatus: 200,
  },
  {
    id: "/auth/steam/callback",
    method: "GET",
    plain: "/auth/steam/callback",
    encoded: "/auth/ste%61m/callback",
    flags: STEAM_FLAGS,
    expectedStatus: 401,
  },
  {
    id: "/auth/steam/consent",
    method: "POST",
    plain: "/auth/steam/consent",
    encoded: "/auth/ste%61m/consent",
    flags: STEAM_FLAGS,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/auth/steam/login",
    method: "GET",
    plain: "/auth/steam/login",
    encoded: "/auth/ste%61m/login",
    flags: STEAM_FLAGS,
    expectedStatus: 403,
  },
  {
    id: "/auth/steam/sync",
    method: "POST",
    plain: "/auth/steam/sync",
    encoded: "/auth/ste%61m/sync",
    flags: STEAM_FLAGS,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/auth/steam/unlink",
    method: "POST",
    plain: "/auth/steam/unlink",
    encoded: "/auth/ste%61m/unlink",
    flags: STEAM_FLAGS,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/community",
    method: "GET",
    plain: "/community",
    encoded: "/%63ommunity",
    expectedStatus: 302,
  },
  {
    id: "/csp-reports",
    method: "POST",
    plain: "/csp-reports",
    encoded: "/csp%2Dreports",
    staging: true,
    expectedStatus: 204,
  },
  { id: "/discord", method: "GET", plain: "/discord", encoded: "/%64iscord", expectedStatus: 302 },
  {
    id: "/e/[key]",
    method: "GET",
    plain: `/e/${EVENT_KEY}`,
    encoded: `/%65/${EVENT_KEY.replace("01", "%301")}`,
    expectedStatus: 503,
  },
  {
    id: "/e/[key].md",
    method: "GET",
    plain: `/e/${EVENT_KEY}.md`,
    encoded: `/%65/${EVENT_KEY}%2Emd`,
    expectedStatus: 503,
  },
  {
    id: "/e/[key]/rsvp",
    method: "POST",
    plain: `/e/${EVENT_KEY}/rsvp`,
    encoded: `/%65/${EVENT_KEY}/%72svp`,
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  { id: "/events", method: "GET", plain: "/events", encoded: "/%65vents", expectedStatus: 503 },
  {
    id: "/events",
    method: "POST",
    plain: "/events",
    encoded: "/%65vents",
    headers: { "content-type": "application/json" },
    body: "{}",
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/events.ics",
    method: "GET",
    plain: "/events.ics",
    encoded: "/events%2eics",
    expectedStatus: 200,
  },
  {
    id: "/events.json",
    method: "GET",
    plain: "/events.json",
    encoded: "/%65vents.json",
    expectedStatus: 401,
  },
  {
    id: "/events.md",
    method: "GET",
    plain: "/events.md",
    encoded: "/events%2Emd",
    expectedStatus: 200,
  },
  {
    id: "/events.rss",
    method: "GET",
    plain: "/events.rss",
    encoded: "/events%2Erss",
    expectedStatus: 200,
  },
  {
    id: "/events/[key]",
    method: "GET",
    plain: `/events/${EVENT_KEY}`,
    encoded: `/%65vents/${EVENT_KEY.replace("01", "%301")}`,
    expectedStatus: 401,
  },
  {
    id: "/events/[key]",
    method: "PATCH",
    plain: `/events/${EVENT_KEY}`,
    encoded: `/%65vents/${EVENT_KEY}`,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/events/[key].ics",
    method: "GET",
    plain: `/events/${EVENT_KEY}.ics`,
    encoded: `/%65vents/${EVENT_KEY}%2eics`,
    expectedStatus: 503,
  },
  {
    id: "/events/[key]/[action]",
    method: "POST",
    plain: `/events/${EVENT_KEY}/publish`,
    encoded: `/%65vents/${EVENT_KEY}/pu%62lish`,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/events/[key]/rsvp",
    method: "PUT",
    plain: `/events/${EVENT_KEY}/rsvp`,
    encoded: `/events/${EVENT_KEY}/%72svp`,
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/events/past",
    method: "GET",
    plain: "/events/past",
    encoded: "/%65vents/past",
    expectedStatus: 503,
  },
  { id: "/faq", method: "GET", plain: "/faq", encoded: "/%66aq", expectedStatus: 200 },
  { id: "/faq.md", method: "GET", plain: "/faq.md", encoded: "/faq%2Emd", expectedStatus: 200 },
  {
    id: "/hotzones",
    method: "GET",
    plain: "/hotzones",
    encoded: "/%68otzones",
    expectedStatus: 200,
  },
  {
    id: "/hotzones/[signal]",
    method: "GET",
    plain: "/hotzones/joins",
    encoded: "/hotzones/%6Aoins",
    expectedStatus: 200,
  },
  { id: "/join", method: "GET", plain: "/join", encoded: "/%6Aoin", expectedStatus: 200 },
  { id: "/join.md", method: "GET", plain: "/join.md", encoded: "/join%2Emd", expectedStatus: 200 },
  {
    id: "/join/callback",
    method: "GET",
    plain: "/join/callback",
    encoded: "/join/call%62ack",
    expectedStatus: 200,
  },
  {
    id: "/join/discord",
    method: "GET",
    plain: "/join/discord",
    encoded: "/join/%64iscord",
    expectedStatus: 302,
    skipLocationMatch: true,
  },
  {
    id: "/leaderboards/discord-sync",
    method: "GET",
    plain: "/leaderboards/discord-sync",
    encoded: "/%6ceaderboards/discord%2dsync",
    expectedStatus: 503,
  },
  {
    id: "/leaderboards/members",
    method: "GET",
    plain: "/leaderboards/members",
    encoded: "/%6ceaderboards/members",
    expectedStatus: 302,
  },
  {
    id: "/llms.txt",
    method: "GET",
    plain: "/llms.txt",
    encoded: "/ll%6ds.txt",
    expectedStatus: 200,
  },
  {
    id: "/login",
    method: "GET",
    plain: "/login?next=%2Fevents",
    encoded: "/%6cogin?next=%2Fevents",
    expectedStatus: 302,
  },
  {
    id: "/logout",
    method: "POST",
    plain: "/logout",
    encoded: "/lo%67out",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/logout/everywhere",
    method: "POST",
    plain: "/logout/everywhere",
    encoded: "/logout/every%77here",
    expectedStatus: 303,
    checkCrossOrigin: true,
  },
  {
    id: "/members",
    method: "GET",
    plain: "/members",
    encoded: "/%6dembers",
    expectedStatus: 302,
  },
  {
    id: "/members/[user]",
    method: "GET",
    plain: `/members/${SUBJECT.userId}`,
    encoded: `/mem%62ers/${SUBJECT.userId}`,
    expectedStatus: 302,
  },
  {
    id: "/members/[user]",
    method: "PATCH",
    plain: `/members/${SUBJECT.userId}`,
    encoded: `/mem%62ers/${SUBJECT.userId}`,
    headers: { accept: "application/json" },
    expectedStatus: 401,
    checkCrossOrigin: true,
  },
  {
    id: "/openapi.json",
    method: "GET",
    plain: "/openapi.json",
    encoded: "/openapi%2Ejson",
    expectedStatus: 200,
  },
  { id: "/privacy", method: "GET", plain: "/privacy", encoded: "/%70rivacy", expectedStatus: 200 },
  {
    id: "/privacy.md",
    method: "GET",
    plain: "/privacy.md",
    encoded: "/privacy%2Emd",
    expectedStatus: 200,
  },
  { id: "/profile", method: "GET", plain: "/profile", encoded: "/%70rofile", expectedStatus: 302 },
  {
    id: "/__probe/alert",
    method: "POST",
    plain: "/__probe/alert",
    encoded: "/%5f_probe/%61lert",
    staging: true,
    flags: { QA_AUTH_TOKEN: QA_TOKEN },
    headers: { [QA_HEADER]: QA_TOKEN },
    expectedStatus: 503,
    checkCrossOrigin: true,
  },
  {
    id: "/__probe/voice-move",
    method: "POST",
    plain: "/__probe/voice-move",
    encoded: "/__probe/%76oice-move",
    staging: true,
    flags: { STAGING_VOICE_MOVE_ENABLED: "true" },
    expectedStatus: 404,
    checkCrossOrigin: true,
  },
  {
    id: "/__probe/voice-move/session",
    method: "POST",
    plain: "/__probe/voice-move/session",
    encoded: "/__probe/voice-move/se%73sion",
    staging: true,
    flags: { STAGING_VOICE_MOVE_ENABLED: "true" },
    expectedStatus: 404,
    checkCrossOrigin: true,
  },
  {
    id: "/robots.txt",
    method: "GET",
    plain: "/robots.txt",
    encoded: "/robot%73.txt",
    expectedStatus: 200,
  },
  { id: "/rules", method: "GET", plain: "/rules", encoded: "/%72ules", expectedStatus: 200 },
  {
    id: "/rules.md",
    method: "GET",
    plain: "/rules.md",
    encoded: "/rules%2Emd",
    expectedStatus: 200,
  },
  {
    id: "/saved-games",
    method: "POST",
    plain: "/saved-games",
    encoded: "/saved%2dgames",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "intent=save&game=alpha&offer=xbox%3A9NALPHA&region=us&name=Alpha&edition=&platform=",
    expectedStatus: 303,
    flags: STEAM_FLAGS,
    checkCrossOrigin: true,
  },
  {
    id: "/sitemap.xml",
    method: "GET",
    plain: "/sitemap.xml",
    encoded: "/site%6dap.xml",
    expectedStatus: 301,
  },
  {
    id: "/sitemap_index.xml",
    method: "GET",
    plain: "/sitemap_index.xml",
    encoded: "/sitemap%5Findex.xml",
    expectedStatus: 200,
  },
  { id: "/terms", method: "GET", plain: "/terms", encoded: "/%74erms", expectedStatus: 200 },
  {
    id: "/terms.md",
    method: "GET",
    plain: "/terms.md",
    encoded: "/terms%2Emd",
    expectedStatus: 200,
  },
  {
    id: "/tools/crossplay-checker",
    method: "GET",
    plain: "/tools/crossplay-checker",
    encoded: "/tools/crossplay%2dchecker",
    expectedStatus: 200,
  },
  {
    id: "/tools/crossplay-checker.md",
    method: "GET",
    plain: "/tools/crossplay-checker.md",
    encoded: "/tools/crossplay%2dchecker.md",
    expectedStatus: 200,
  },
  {
    id: "/tools/game-picker",
    method: "GET",
    plain: "/tools/game-picker",
    encoded: "/tools/game%2dpicker",
    expectedStatus: 200,
  },
  {
    id: "/tools/timezone-planner",
    method: "GET",
    plain: "/tools/timezone-planner",
    encoded: "/tools/timezone%2dplanner",
    expectedStatus: 200,
  },
  {
    id: "/tools/timezone-planner.md",
    method: "GET",
    plain: "/tools/timezone-planner.md",
    encoded: "/tools/timezone%2dplanner.md",
    expectedStatus: 200,
  },
  { id: "/up", method: "GET", plain: "/up", encoded: "/%75p", expectedStatus: 503 },
  { id: "/version", method: "GET", plain: "/version", encoded: "/%76ersion", expectedStatus: 200 },
  {
    id: "/.well-known/security.txt",
    method: "GET",
    plain: "/.well-known/security.txt",
    encoded: "/.well-known/%73ecurity.txt",
    expectedStatus: 200,
  },
];

function cookieNames(response: Response): string[] {
  return response.headers.getSetCookie().map((line) => line.split("=", 1)[0]!);
}

function normalizeBody(body: string, requestId: string | null): string {
  let normalized = requestId ? body.replaceAll(requestId, "<request-id>") : body;
  normalized = normalized.replace(
    /https:\/\/discord\.com\/oauth2\/authorize\?[^"<\s]+/g,
    "https://discord.com/oauth2/authorize?<oauth>",
  );
  return normalized;
}

describe("percent-encoded route parity across the whole Kit route list", () => {
  it("covers every mounted SvelteKit route without unlisted gaps", async () => {
    const { manifest } = (await import(/* @vite-ignore */ inject("kitApp"))) as {
      manifest: KitManifest;
    };
    const covered = new Set(PARITY_CASES.map((entry) => entry.id));
    const missing: string[] = [];
    const duplicated: string[] = [];
    for (const { id } of manifest.routes) {
      if (id.startsWith("/__site/")) continue;
      const inParity = covered.has(id);
      const inLiteral = Object.hasOwn(LITERAL_ONLY_ROUTES, id);
      if (!inParity && !inLiteral) missing.push(id);
      if (inParity && inLiteral) duplicated.push(id);
    }
    expect(missing, "Unclassified Kit routes missing from encoded-route parity check").toEqual([]);
    expect(duplicated, "Routes listed in both parity and literal-only maps").toEqual([]);
  });

  describe("matches access check, handler, headers and body on every registered route", () => {
    it.each(
      PARITY_CASES.map((entry, index) => [
        `${index + 1}. ${entry.method} ${entry.plain} vs ${entry.encoded} (${entry.role ?? "guest"})`,
        entry,
      ]),
    )("%s", async (_name, entry) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      vi.spyOn(reads, "listFeed").mockResolvedValue([calendarRow({ game: "Chess" })]);
      vi.spyOn(discordWidgetHealth, "url").mockImplementation((guildId) =>
        discordWidgetUrl(guildId),
      );
      vi.spyOn(discordWidgetHealth, "snapshot").mockReturnValue(null);

      const origin = entry.staging
        ? STAGING_APP_URL
        : entry.loopback
          ? "http://127.0.0.1:8787"
          : env.APP_URL;
      const send = async (path: string, requestOrigin = origin) => {
        const sessions = createMemorySessionStore();
        const cookie =
          entry.role === "moderator"
            ? await cookieFor(sessions, MODERATOR)
            : entry.role === "member"
              ? await cookieFor(sessions, MEMBER)
              : undefined;
        const headers: Record<string, string> = {
          ...(entry.method !== "GET" && entry.method !== "HEAD" ? { origin: requestOrigin } : {}),
          ...(cookie ? { cookie } : {}),
          ...entry.headers,
        };
        const bindings = {
          ...env,
          APP_URL: origin,
          SESSION_STORE: sessions,
          ...(["/events.ics", "/events.json", "/events.md", "/events.rss"].includes(entry.id)
            ? { ADMIN_DB: drizzle.mock() }
            : {}),
          ...entry.flags,
        };
        const response = await site.request(
          path,
          { method: entry.method, headers, body: entry.body },
          bindings,
        );
        return { response, body: await response.text() };
      };

      const plain = await send(entry.plain);
      const encoded = await send(entry.encoded);
      const label = `${entry.method} ${entry.plain} vs ${entry.encoded}`;

      expect(plain.response.status, `${label} plain status`).toBe(entry.expectedStatus);
      expect(encoded.response.status, `${label} encoded status`).toBe(plain.response.status);
      expect(encoded.response.headers.get("x-two-renderer"), label).toBe(
        plain.response.headers.get("x-two-renderer"),
      );
      expect(encoded.response.headers.get("content-type"), label).toBe(
        plain.response.headers.get("content-type"),
      );
      expect(encoded.response.headers.get("cache-control"), label).toBe(
        plain.response.headers.get("cache-control"),
      );
      expect(encoded.response.headers.get("vary"), label).toBe(plain.response.headers.get("vary"));
      expect(encoded.response.headers.get("allow"), label).toBe(
        plain.response.headers.get("allow"),
      );
      expect(encoded.response.headers.get("www-authenticate"), label).toBe(
        plain.response.headers.get("www-authenticate"),
      );
      expect(encoded.response.headers.get("referrer-policy"), label).toBe(
        plain.response.headers.get("referrer-policy"),
      );
      expect(encoded.response.headers.get("content-security-policy"), label).toBe(
        plain.response.headers.get("content-security-policy"),
      );
      if (!entry.skipLocationMatch) {
        expect(encoded.response.headers.get("location"), label).toBe(
          plain.response.headers.get("location"),
        );
      }
      expect(cookieNames(encoded.response), label).toEqual(cookieNames(plain.response));
      expect(normalizeBody(encoded.body, encoded.response.headers.get("x-request-id")), label).toBe(
        normalizeBody(plain.body, plain.response.headers.get("x-request-id")),
      );

      if (entry.checkCrossOrigin) {
        const plainCross = await send(entry.plain, "https://foreign.invalid");
        const encodedCross = await send(entry.encoded, "https://foreign.invalid");
        expect(plainCross.response.status, `${label} plain cross-origin`).toBe(403);
        expect(encodedCross.response.status, `${label} encoded cross-origin`).toBe(403);
      }
    });
  });

  it("derives member-protected fallback boundaries from ROUTE_MANIFEST including future routes", async () => {
    const synthetic = [
      ...ROUTE_MANIFEST,
      {
        method: "GET",
        path: "/vault",
        enabled: true,
        reads: { resource: "vault", action: "view" as const, route: "vault.index" },
      },
    ];
    const boundaries = memberProtectedBoundaries(synthetic);
    expect(boundaries.map((b) => b.prefix)).toEqual([
      "/profile",
      "/members",
      "/leaderboards/members",
      "/vault",
    ]);
    const guestPut = await fetchPublicFallback(
      new Request(`${env.APP_URL}/%76ault`, {
        method: "PUT",
        headers: { origin: env.APP_URL, accept: "application/json" },
      }),
      env,
      "0123456789abcdef",
      true,
      async () => "not found",
      boundaries,
    );
    expect(guestPut.response.status).toBe(401);
  });

  it("keeps double encoding, stray percent, malformed keys and literal-only encoded routes refused", async () => {
    const flags = {
      ...STEAM_FLAGS,
      ...REVIEW_FLAGS,
      DEALS_HUB_ENABLED: "true",
      GAMES_INDEX_ENABLED: "true",
      ALERT_STOP_SECRET: ALERT_SECRET,
      AGENT_EVENTS_ENABLED: "true",
    };
    const refusedGets = [
      "/%2561bout",
      "/%2561dmin",
      "/tools/game%252dpicker",
      "/alerts/%2573top",
      "/about%252Emd",
      "/about%",
      "/about%ZZ",
      "/%E0%A4%A",
      "/tools%2Fgame-picker",
      "/%64eals",
      "/deals%2emd",
      "/%67ames",
      "/games/%6bnown.md",
      "/game-reviews/ha%64es",
      "/igdb-images/t_cover_big/%63o1234.jpg",
    ];
    for (const path of refusedGets) {
      const response = await site.request(path, { method: "GET" }, { ...env, ...flags });
      expect(response.status, path).toBe(404);
      expect(response.headers.has("set-cookie"), path).toBe(false);
    }

    for (const bad of [
      "%",
      "__data.json",
      "bad%2Fkey",
      `%2530${EVENT_KEY.slice(1)}`,
      `%%33%30${EVENT_KEY.slice(1)}`,
    ]) {
      const pub = await site.request(`/api/public/events/${bad}`, { method: "GET" }, env);
      expect(pub.status, `/api/public/events/${bad}`).toBe(422);
      const priv = await site.request(`/events/${bad}`, { method: "GET" }, env);
      expect(priv.status, `/events/${bad}`).toBe(401);
    }

    const memberStore = createMemorySessionStore();
    const memberCookie = await cookieFor(memberStore, MEMBER);
    for (const method of ["GET", "HEAD"] as const) {
      const guestIcs = await site.request("/events/bad%0Akey.ics", { method }, env);
      expect(guestIcs.status, `${method} guest /events/bad%0Akey.ics`).toBe(401);
      expect(guestIcs.headers.get("content-type"), `${method} guest content-type`).toMatch(
        /^application\/json\b/,
      );
      const memberIcs = await site.request(
        "/events/bad%0Akey.ics",
        { method, headers: { cookie: memberCookie } },
        { ...env, SESSION_STORE: memberStore },
      );
      expect(memberIcs.status, `${method} member /events/bad%0Akey.ics`).toBe(404);
      expect(memberIcs.headers.get("content-type"), `${method} member content-type`).toMatch(
        /^application\/json\b/,
      );
    }

    const refusedPosts = [
      "/account/%2567ames",
      "/auth/ste%2561m/sync",
      "/%2561pi/agent%2Devents",
      "/%2561dmin/game-reviews",
      "/account%2Fgames",
      "/account/%ZZ",
      "/account/%E0%A4%A",
      "/account/games/__data.json",
      "/saved%252dgames",
      "/saved%2Fgames",
      "/saved-games/__data.json",
    ];
    for (const path of refusedPosts) {
      const response = await site.request(
        path,
        { method: "POST", headers: { origin: env.APP_URL } },
        { ...env, ...flags },
      );
      expect(response.status, path).toBe(404);
    }
  });
});
