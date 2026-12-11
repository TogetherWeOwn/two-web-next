// AI-friendly machine formats (A2): curated Markdown alternates + /llms.txt.
//
// Pure builders: no I/O, no session, no database. About/FAQ/rules bodies share
// the copy the HTML screens render, so it cannot drift; the
// routes in ./routes.ts only add headers and reads. Public fields only —
// never attendee identities, RSVP records, waitlist state, or raw Discord ids.
import { aboutPageData } from "../about-content";
import {
  CROSSPLAY_GAMES,
  CROSSPLAY_JOIN,
  CROSSPLAY_MARKDOWN,
  CROSSPLAY_PATH,
  CROSSPLAY_TITLE,
  formatPool,
} from "../crossplay";
import { CROSSPLAY_ORIGIN, PAGE_DESCRIPTIONS, canonicalUrl } from "../seo";
import { DEALS_MARKDOWN_PATH } from "../games/routes";
import { effectiveZone, formatEventWhen as mdDetailInstant } from "../events/date-format";
import { fmt } from "../events/pages-shared";
import { POLICY_VERSION } from "../privacy";
import { POLICY_MARKDOWN } from "../privacy-content";
import { PREVIOUS_PUBLISHED_POLICIES } from "../privacy-history";
import { TERMS_DESCRIPTION } from "./terms";
import { FAQS } from "../faq-content";
import { JOIN_INTRO } from "../screens/join";
import { RULES, RULES_INTRO } from "../rules-content";
import {
  OPEN_LOBBY_EXAMPLE,
  PLANNER_DESCRIPTION,
  PLANNER_JOIN,
  PLANNER_MARKDOWN,
  PLANNER_PATH,
  PLANNER_TITLE,
} from "../timezone-planner";

export const MARKDOWN_MIME = "text/markdown; charset=utf-8";

/** Static leaves mirror the HTML leaf TTL. */
export const STATIC_MD_CACHE = "public, max-age=3600";

/** Event machine formats mirror the feed TTL. */
export const FEED_MD_CACHE = "public, max-age=300";

export interface MdEvent {
  eventKey: string;
  title: string;
  game: string | null;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  location: string | null;
  capacity: number | null;
  /** Null on collection rows (feed scope carries no counts — same as RSS). */
  goingCount: number | null;
  /** Seat occupancy for the full signal; null where the count is unknown
   * (collection rows) or the rollup is unavailable. */
  goingOccupancy: number | null;
  /** Published or past: drafts/cancelled never reach the detail builder. */
  status: "published" | "past";
  /** Optional accessibility notes; the detail section renders only when set
   * (trimmed, non-blank). Collection rows omit it. */
  accessibilityNotes?: string | null;
  /** Public host + joining details, when the row carries them (same column
   * names as the public event row so the route mapper's spread carries them).
   * Optional for older row fixtures; builders treat absent/blank as "render
   * nothing extra". */
  organizer_name?: string | null;
  join_url?: string | null;
  join_instructions?: string | null;
}

/** Lineup line with an occupancy-based full signal. The attributable count
 * can read a free seat a nameless row already holds, so `full` comes from
 * occupancy — the same aggregate the write path enforces. */
function lineupLine(e: Pick<MdEvent, "goingCount" | "goingOccupancy" | "capacity">): string | null {
  if (e.goingCount === null) return null;
  const seats = e.capacity !== null ? ` of ${e.capacity}` : "";
  const full = e.goingOccupancy !== null && e.capacity !== null && e.goingOccupancy >= e.capacity;
  return `- Lineup: ${e.goingCount} going${seats}${full ? " (full)" : ""}`;
}

/**
 * Keep event-authored text inert in machine Markdown: no author-controlled
 * HTML, link (including autolink) or image nodes can form when a CommonMark
 * reader parses the output. Backslashes first (so later escapes stay literal),
 * then brackets (link/image labels), then `<` (tags, comments, autolinks —
 * every inline HTML/autolink node opens with `<`). Line-leading block openers
 * still take a `\` prefix so blocks can never start. `&` is deliberately left
 * alone: entities expand after tag parsing, so `&lt;` stays text while prose
 * like `AT&T` stays byte-identical. Emphasis, code spans and Unicode pass
 * through — they form no HTML/link/image nodes.
 *
 * Markup only: a hostile sentence that reads as an instruction stays a
 * sentence. Escaping says nothing about natural-language prompt injection.
 */
const MD_BLOCK_START =
  /^\s{0,3}(#{1,6}\s|>\s?|\d+[.)]\s|[-*+]\s|```|~~~|={1,}\s*$|-{1,}\s*$|\*{3,}\s*$|_{3,}\s*$|<)/;
const MD_INDENTED_CODE = /^( {4}|\t)/;

export function mdText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/</g, "\\<")
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((line) => (MD_BLOCK_START.test(line) || MD_INDENTED_CODE.test(line) ? `\\${line}` : line))
    .join("\n");
}

const mdInlineText = (value: string): string => mdText(value.replace(/\r\n|\r|\n/g, " "));

/** Blank = null, missing, empty, or whitespace-only: those render no line. */
const nonBlank = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const hostLine = (e: Pick<MdEvent, "organizer_name">): string | null => {
  const host = nonBlank(e.organizer_name);
  return host ? `- Host: ${mdInlineText(host)}` : null;
};

/**
 * Public joining details as inert text: the URL rides inside
 * `\[url\](url)`-shaped text whose escaped label brackets stop any
 * CommonMark reader forming a link node (an author URL never becomes a
 * followed link), while agents still read the URL after the stable
 * `/^- Join: /` label. Both copies run through the inline escaper — the
 * stored URL is admin-validated, not trusted: a hostile `<tag>` or newline
 * must stay inert here exactly as in every other author field.
 * Byte-identical to the stored URL on well-formed links. Instructions ride
 * the same line as escaped text.
 */
const joinLine = (e: Pick<MdEvent, "join_url" | "join_instructions">): string | null => {
  const url = nonBlank(e.join_url);
  const text = nonBlank(e.join_instructions);
  if (!url && !text) return null;
  const parts = [
    url ? `\\[${mdInlineText(url)}\\](${mdInlineText(url)})` : null,
    text ? mdInlineText(text) : null,
  ].filter((part): part is string => part !== null);
  return `- Join: ${parts.join(" ")}`;
};

const sourceLine = (appUrl: string, path: string): string =>
  `> Canonical page: ${canonicalUrl(appUrl, path)} · Markdown alternate: ${canonicalUrl(appUrl, `${path}.md`)}`;

const leafFooter = (appUrl: string): string =>
  `[Join with Discord](${canonicalUrl(appUrl, "/join")}) · [Back to the homepage](${canonicalUrl(appUrl, "/")})`;

export function mdCrossplay(): string {
  return [
    `# ${CROSSPLAY_TITLE}`,
    "",
    sourceLine(CROSSPLAY_ORIGIN, CROSSPLAY_PATH),
    "",
    PAGE_DESCRIPTIONS.crossplay,
    "",
    "Each party pool lists the platforms that can play together in the named mode.",
    "",
    ...CROSSPLAY_GAMES.map(
      (game) =>
        `- [${mdInlineText(game.title)}](${canonicalUrl(CROSSPLAY_ORIGIN, CROSSPLAY_PATH)}?game=${encodeURIComponent(game.slug)}) — ${mdInlineText(game.activity)}, up to ${game.maxSquad} players. Party pools: ${game.pools.map(formatPool).join(" / ")}. ${mdInlineText(game.note)}`,
    ),
    "",
    `[Join TWO Discord](${canonicalUrl(CROSSPLAY_ORIGIN, CROSSPLAY_JOIN)}) · [Browse events](${canonicalUrl(CROSSPLAY_ORIGIN, "/events")})`,
    "",
  ].join("\n");
}

export function mdAbout(appUrl: string): string {
  const { strap, lead, facts } = aboutPageData(appUrl);
  return [
    "# About Together We Own",
    "",
    sourceLine(appUrl, "/about"),
    "",
    strap,
    "",
    lead,
    "",
    ...facts.flatMap(([term, definition]) => [`## ${term}`, "", definition, ""]),
    leafFooter(appUrl),
    "",
  ].join("\n");
}

export function mdFaq(appUrl: string): string {
  const out = [
    "# Frequently asked questions",
    "",
    sourceLine(appUrl, "/faq"),
    "",
    "New here? Start here.",
    "",
    "Short answers to what newcomers actually ask. If yours isn't here, ask in general or DM a moderator.",
    "",
  ];
  for (const group of FAQS) {
    out.push(`## ${mdText(group.section)}`, "");
    for (const [q, a, link] of group.items) {
      const answer = mdText(a) + (link ? ` [${mdInlineText(link.label)}](${link.href})` : "");
      out.push(`### ${mdText(q)}`, "", answer, "");
    }
  }
  out.push(leafFooter(appUrl), "");
  return out.join("\n");
}

export function mdRules(appUrl: string, stamp: { iso: string; label: string } | null): string {
  const out = ["# House rules", "", sourceLine(appUrl, "/rules"), "", RULES_INTRO, ""];
  if (stamp) out.push(`Last updated ${stamp.label} (${stamp.iso}).`, "");
  RULES.forEach(([name, body], i) => {
    out.push(`## ${i + 1}. ${mdText(name)}`, "", mdText(body), "");
  });
  out.push(leafFooter(appUrl), "");
  return out.join("\n");
}

export function mdPrivacy(appUrl: string): string {
  return [
    "# Privacy policy",
    "",
    sourceLine(appUrl, "/privacy"),
    "",
    `Version ${POLICY_VERSION}`,
    "",
    POLICY_MARKDOWN.trimEnd(),
    "",
    "## Previous published versions",
    "",
    "Historical snapshots kept in the site's public history. These are not the current policy.",
    "",
    ...PREVIOUS_PUBLISHED_POLICIES.map(
      (entry) => `- [Version ${entry.version} on GitHub (public repository)](${entry.href})`,
    ),
    "",
    leafFooter(appUrl),
    "",
  ].join("\n");
}

export function mdJoin(appUrl: string, inviteUrl: string): string {
  return [
    "# Join Together We Own",
    "",
    sourceLine(appUrl, "/join"),
    "",
    JOIN_INTRO,
    "",
    "One click with Discord and we'll add you to the server — no invite link, no waiting.",
    "",
    "## How it works",
    "",
    `1. Open [the one-click join](${canonicalUrl(appUrl, "/join/discord")}) and approve with Discord.`,
    "2. The bot adds you to the server; accept the rules on Discord's membership screen and you're in.",
    `3. Prefer an invite link? Use ${inviteUrl} instead, then accept the rules the same way.`,
    "",
    "Signing in asks Discord for two scopes — `identify`, so the site knows who you are, and `guilds.join`, so the bot can add you in one click. If you separately choose to link other accounts, we ask Discord once for the `connections` scope and keep only the accounts you choose to link. We never ask Discord for your email address or your list of servers.",
    "",
    `No account is needed to look around: [upcoming events](${canonicalUrl(appUrl, "/events")}) are public.`,
    "",
  ].join("\n");
}

function mdEventWhen(e: MdEvent): string {
  const zone = effectiveZone(e.timezone);
  return `${fmt(e.startsAt, zone)} (${zone})`;
}

const mdZoneLabel = effectiveZone;

function mdEventBlock(appUrl: string, e: MdEvent): string[] {
  const out = [
    `## [${mdInlineText(e.title)}](${canonicalUrl(appUrl, `/e/${e.eventKey}`)})`,
    "",
    `- When: ${mdEventWhen(e)}`,
  ];
  if (e.game) out.push(`- Game: ${mdInlineText(e.game)}`);
  if (e.location) out.push(`- Where: ${mdInlineText(e.location)}`);
  const host = hostLine(e);
  if (host) out.push(host);
  const lineup = lineupLine(e);
  if (lineup) out.push(lineup);
  out.push(`- Markdown: ${canonicalUrl(appUrl, `/e/${e.eventKey}.md`)}`);
  if (e.description) out.push("", mdText(e.description));
  out.push("");
  return out;
}

export function mdEvents(appUrl: string, rows: MdEvent[]): string {
  const out = [
    "# Upcoming events at Together We Own",
    "",
    sourceLine(appUrl, "/events"),
    "",
    "Game nights, tournaments, whatever the community puts on. Anyone can read this list — including signed-out visitors arriving from a Discord link.",
    "",
  ];
  if (rows.length === 0) {
    out.push("No upcoming events are scheduled right now. Check back soon.", "");
  } else {
    for (const e of rows) out.push(...mdEventBlock(appUrl, e));
  }
  out.push(
    `Per-event Markdown template: ${canonicalUrl(appUrl, "/e/:key")}.md next to each event page (replace :key with the event key).`,
    "",
  );
  return out.join("\n");
}

export function mdEvent(appUrl: string, e: MdEvent): string {
  const lineup = lineupLine(e);
  const accessibilityNotes = e.accessibilityNotes?.trim();
  const host = hostLine(e);
  // The HTML detail gates "How to join" to published/draft rows; past events
  // show no joining section, so neither does their Markdown alternate. The
  // Host line is ungated on both sides.
  const join = e.status === "past" ? null : joinLine(e);
  return [
    `# ${mdInlineText(e.title)}`,
    "",
    sourceLine(appUrl, `/e/${e.eventKey}`),
    "",
    `- Status: ${e.status === "past" ? "past" : "scheduled"}`,
    `- Starts: ${mdDetailInstant(e.startsAt, e.timezone)} (${mdZoneLabel(e.timezone)})`,
    `- Ends: ${mdDetailInstant(e.endsAt, e.timezone)} (${mdZoneLabel(e.timezone)})`,
    ...(e.game ? [`- Game: ${mdInlineText(e.game)}`] : []),
    ...(e.location ? [`- Where: ${mdInlineText(e.location)}`] : []),
    ...(host ? [host] : []),
    ...(join ? [join] : []),
    ...(lineup ? [lineup] : []),
    ...(e.description ? ["", `## About this event`, "", mdText(e.description)] : []),
    ...(accessibilityNotes ? ["", "## Accessibility", "", mdText(accessibilityNotes)] : []),
    "",
    `[Add to calendar (.ics)](${canonicalUrl(appUrl, `/events/${e.eventKey}.ics`)}) · [See upcoming events](${canonicalUrl(appUrl, "/events")})`,
    "",
  ].join("\n");
}

export function mdEventGone(appUrl: string, e: Pick<MdEvent, "title" | "eventKey">): string {
  return [
    `# ${mdInlineText(e.title)}`,
    "",
    sourceLine(appUrl, `/e/${e.eventKey}`),
    "",
    "Cancelled — this event was cancelled.",
    "",
    `[See upcoming events](${canonicalUrl(appUrl, "/events")})`,
    "",
  ].join("\n");
}

export function mdTimezonePlanner(appUrl: string): string {
  return [
    `# ${PLANNER_TITLE}`,
    "",
    PLANNER_DESCRIPTION,
    "",
    "Choose two to four player regions and a date in Player 1’s time zone. Shared windows show when everyone is between 6 PM and midnight. The squad link saves the regions, date and start time.",
    "",
    "Copy a Discord timestamp as `<t:UNIX:F>` for the full date and time, `<t:UNIX:R>` for relative time or `<t:UNIX:t>` for short time.",
    "",
    `TWO Open Lobby winter example: ${OPEN_LOBBY_EXAMPLE.summary}.`,
    "",
    `[Open the planner](${canonicalUrl(appUrl, PLANNER_PATH)}) · [Join TWO Discord](${canonicalUrl(appUrl, PLANNER_JOIN)}) · [Browse events](${canonicalUrl(appUrl, "/events")})`,
    "",
  ].join("\n");
}

const MD_PAGES: Array<{ path: string; md: string; label: string; blurb: string }> = [
  {
    path: PLANNER_PATH,
    md: PLANNER_MARKDOWN,
    label: PLANNER_TITLE,
    blurb: "Compare two to four gaming time zones and copy Discord timestamps.",
  },
  {
    path: "/about",
    md: "/about.md",
    label: "About",
    blurb: "What the community is: voice-first, no application, open doors.",
  },
  {
    path: "/faq",
    md: "/faq.md",
    label: "FAQ",
    blurb:
      "Short answers for newcomers: joining, the first week, ranks, website RSVPs, Discord reminders, tickets and profiles.",
  },
  {
    path: "/rules",
    md: "/rules.md",
    label: "House rules",
    blurb: "The five house rules plus their last-updated stamp.",
  },
  {
    path: "/privacy",
    md: "/privacy.md",
    label: "Privacy policy",
    blurb: "Versioned privacy policy: what the site stores, who can see it, how to be removed.",
  },
  {
    path: "/terms",
    md: "/terms.md",
    label: "Terms of Use",
    blurb: TERMS_DESCRIPTION,
  },
  {
    path: "/join",
    md: "/join.md",
    label: "Join",
    blurb: "Join via the Discord handoff: one-click approve or an invite link.",
  },
  {
    path: CROSSPLAY_PATH,
    md: CROSSPLAY_MARKDOWN,
    label: "Crossplay checker",
    blurb: "Check which PS5, Xbox Series X|S and PC games support your squad.",
  },
];

export function llmsTxt(
  appUrl: string,
  { games = false, deals = false }: { games?: boolean; deals?: boolean } = {},
): string {
  const out = [
    "# Together We Own",
    "",
    "> An adult gaming community. Public pages below are open to search engines and AI assistants answering from public content; link back to the canonical page.",
    "",
    "## Pages",
    "",
  ];
  for (const p of MD_PAGES)
    out.push(
      `- [${p.label}](${canonicalUrl(appUrl, p.path)}): ${p.blurb} Markdown: ${canonicalUrl(appUrl, p.md)}`,
    );
  if (games) {
    out.push(
      "",
      "## Games",
      "",
      `- [Games](${canonicalUrl(appUrl, "/games")}): browse the public game catalog. Game data by [IGDB.com](https://www.igdb.com/).`,
    );
  }
  if (deals) {
    out.push(
      "",
      "## Deals",
      "",
      `- [Game deals](${canonicalUrl(appUrl, "/deals")}): verified store offers with affiliate disclosure and IGDB credit. [Markdown](${canonicalUrl(appUrl, DEALS_MARKDOWN_PATH)}).`,
    );
  }
  out.push(
    "",
    "## Events",
    "",
    `- [Upcoming events](${canonicalUrl(appUrl, "/events")}): published events only. Machine list: ${canonicalUrl(appUrl, "/events.md")}`,
    `- Event pages live at ${canonicalUrl(appUrl, "/e/:key")} (template: replace :key with an event key) with a Markdown alternate at ${canonicalUrl(appUrl, "/e/:key")}.md next to each page. Cancelled events answer 410; drafts are never listed.`,
    "",
    "## Machine access",
    "",
    `- Read-only remote tools over MCP at ${canonicalUrl(appUrl, "/mcp")}: \`list_events\`, \`get_event\`, \`get_community\`, \`get_join\`. Typed results, published content only, at most 20 rows and 32 KiB per response.`,
    `- REST discovery: ${canonicalUrl(appUrl, "/openapi.json")} (OpenAPI 3.1 for the same four reads).`,
    "- Agent guide: [docs/machine-interface.md](https://github.com/TogetherWeOwn/two-web-next/blob/main/docs/machine-interface.md) — error codes, limits, next actions and the offline contract check.",
    "",
    "## Notes",
    "",
    "- There is no public listing of members: profiles are members-only and never appear here.",
    "- Joining happens only through the Discord handoff on the join page; sign-in stays in the browser.",
    "- Poll these documents cheaply: send If-None-Match with the ETag you last saw and an unchanged document answers 304 with no body.",
    "- Event pages show Starts and Ends in the event timezone with the UTC offset; invalid stored timezones fall back to ISO UTC.",
    "",
  );
  return out.join("\n");
}
