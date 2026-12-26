import { Column, getTableName, is } from "drizzle-orm";
import { refuseMemberRead, type NonSensitiveRead } from "../member-reads";
import { rankedRosterPrefix } from "./roster-statement";

export type SelectedField = { path: string[]; field: unknown };
export const normalizedStatement = (statement: string) => statement.trim().replace(/\s+/g, " ");

const fixedStatements = {
  "affiliate-programs":
    'select "store_key", "name", "network", "affiliate_tag", "utm_template", "enabled", "updated_at", "link_method", "param_name", "link_template", "product_hosts" from "store_affiliate_configs" order by "store_affiliate_configs"."store_key" asc limit $1',
  "join-funnel":
    'select "outcome", count(*) from "join_attempts" where "join_attempts"."created_at" >= $1 group by "join_attempts"."outcome"',
  "search-widget":
    'select "normalized_query", count(*), max("occurred_at") from "event_search_logs" where "event_search_logs"."result_count" = $1 group by "event_search_logs"."normalized_query" order by count(*) desc, "event_search_logs"."normalized_query" asc limit $2',
  "leaderboard-hides":
    "select known.guild_id, hidden.member_id from web_v1.leaderboard_visibility known left join web_v1.leaderboard_hidden_members hidden on true where known.support_hides_confirmed",
  timeouts:
    "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
};
const goingCountsLegacy =
  /^select "event_id", count\(\*\) from "rsvps" where \("rsvps"\."event_id" in \(\$\d+(?:, \$\d+)*\) and "rsvps"\."status" = \$\d+\) group by "rsvps"\."event_id"$/;
const goingCountsNamed =
  /^select "rsvps"\."event_id", count\(\*\) from "rsvps" inner join "users" on "rsvps"\."user_id" = "users"\."id" where \("rsvps"\."event_id" in \(\$\d+(?:, \$\d+)*\) and "rsvps"\."status" = \$\d+ and "users"\."username" <> \$\d+\) group by "rsvps"\."event_id"$/;
const rosterCountUnfiltered =
  /^select count\(\*\) from "rsvps" inner join "events" on "events"\."id" = "rsvps"\."event_id" where "events"\."event_key" = \$\d+$/;
const rosterCountFiltered =
  /^select count\(\*\) from "rsvps" inner join "events" on "events"\."id" = "rsvps"\."event_id" left join "users" on "users"\."id" = "rsvps"\."user_id" where \("events"\."event_key" = \$\d+ and "users"\."username" ilike \$\d+\)$/;
const rosterCountStatus =
  /^select count\(\*\) from "rsvps" inner join "events" on "events"\."id" = "rsvps"\."event_id" where \("events"\."event_key" = \$\d+ and "rsvps"\."status" = \$\d+\)$/;
const rosterCountStatusFiltered =
  /^select count\(\*\) from "rsvps" inner join "events" on "events"\."id" = "rsvps"\."event_id" left join "users" on "users"\."id" = "rsvps"\."user_id" where \("events"\."event_key" = \$\d+ and "rsvps"\."status" = \$\d+ and "users"\."username" ilike \$\d+\)$/;
const directoryCount =
  /^select count\(\*\) from "users" left join "profiles" on "profiles"\."user_id" = "users"\."id" where \("users"\."member" = \$\d+ and "users"\."username" <> \$\d+ and \("profiles"\."leaderboard_opt_out" is null or "profiles"\."leaderboard_opt_out" = \$\d+\) and "users"\."id" <> all\(string_to_array\(\$\d+, ','\)\)(?: and normalize\("users"\."username", nfkc\) ilike \$\d+)?\)$/;
const fillCount =
  /select count\(\*\) from "rsvps" where \("rsvps"\."event_id" = "events"\."id" and "rsvps"\."status" = \$\d+\)/g;
const featuredEditRead = `select "id", "legacy_id", "title", "body", "url", "image_url", "image_alt", "is_published", "position", "starts_at", "ends_at", "created_by", "created_at", "updated_at", CASE WHEN isfinite("starts_at") THEN to_char("starts_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || CASE WHEN EXTRACT(YEAR FROM "starts_at" AT TIME ZONE 'UTC') < 0 THEN ' BC' ELSE '' END ELSE "starts_at"::text END, CASE WHEN isfinite("ends_at") THEN to_char("ends_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || CASE WHEN EXTRACT(YEAR FROM "ends_at" AT TIME ZONE 'UTC') < 0 THEN ' BC' ELSE '' END ELSE "ends_at"::text END from "featured_contents" where "featured_contents"."id" = $1`;

const seriesContextRead = `select "id", case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $1 then "event_key" end, case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $2 then "title" end, "starts_at", "ends_at", case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $3 then "timezone" end, case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $4 then "location" end, case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $5 then "game" end, "rsvp_open", case when ( octet_length("events"."event_key") + octet_length("events"."title") + octet_length("events"."timezone") + coalesce(octet_length("events"."location"), 0) + coalesce(octet_length("events"."game"), 0) + coalesce(octet_length("events"."organizer_name"), 0) ) <= $6 then "organizer_name" end, "recurrence_index", ( octet_length("event_key") + octet_length("title") + octet_length("timezone") + coalesce(octet_length("location"), 0) + coalesce(octet_length("game"), 0) + coalesce(octet_length("organizer_name"), 0) ) <= $7 from "events" where ("events"."status" in ($8, $9) and isfinite("events"."starts_at") and ("events"."id" = $10 or "events"."parent_event_id" = $11)) order by "events"."recurrence_index" asc, "events"."id" asc limit $12`;

const endedSeriesContextRead = seriesContextRead.replace(
  '"recurrence_index", ( octet_length',
  '"recurrence_index", "status", ( octet_length',
);

export function validateNonSensitiveRead(
  classification: NonSensitiveRead,
  statement: string,
  fields?: SelectedField[],
): void {
  const query = normalizedStatement(statement);
  if (classification === "going-counts") {
    if (!goingCountsLegacy.test(query) && !goingCountsNamed.test(query)) refuseMemberRead();
    return;
  }
  if (classification === "roster-count") {
    if (
      !rosterCountUnfiltered.test(query) &&
      !rosterCountFiltered.test(query) &&
      !rosterCountStatus.test(query) &&
      !rosterCountStatusFiltered.test(query)
    )
      refuseMemberRead();
    return;
  }
  if (classification === "directory-count") {
    if (!directoryCount.test(query)) refuseMemberRead();
    return;
  }
  if (
    classification !== "events" &&
    classification !== "featured" &&
    classification !== "activity-log"
  ) {
    if (query !== fixedStatements[classification]) refuseMemberRead();
    return;
  }
  if (classification === "featured" && fields?.length && query === featuredEditRead) return;
  if (
    classification === "events" &&
    fields?.length &&
    (query === seriesContextRead || query === endedSeriesContextRead)
  )
    return;
  const table =
    classification === "events"
      ? "events"
      : classification === "featured"
        ? "featured_contents"
        : "activity_log";
  if (classification === "activity-log" && /\bproperties\b/i.test(query)) refuseMemberRead();
  if (
    !fields?.length ||
    fields.some(({ field }) => !is(field, Column) || getTableName(field.table) !== table)
  )
    refuseMemberRead();
  const checked =
    classification === "events" ? query.replace(fillCount, "fixed_going_count") : query;
  if (
    /\b(?:users|profiles|rsvps|join_attempts|member_steam_(?:games|link_requests|links)|member_(?:game_(?:editions|lists)|alert_emails)|game_review(?:s|_reports)|event_echo_members|web_session(?:s|_grace))\b/i.test(
      checked,
    )
  )
    refuseMemberRead();
}

export function rawMemberOwner(statement: string): string | undefined {
  const query = normalizedStatement(statement);
  const owners = new Map([
    [
      "select member_id, joined_at, tenure_days, rank_key, is_current_member from web_v1.members where member_id = $1 limit 1",
      "member_id",
    ],
    [
      "select member_id, milestone, occurred_at, detail from web_v1.member_milestones where member_id = $1 order by occurred_at desc, milestone asc, detail asc nulls last limit 101",
      "member_id",
    ],
    [
      "select member_id, rooms_sparked_season, current_streak_days, is_founding_regular from web_v1.member_voice_seeding where member_id = $1 and season_id = $2 limit 1",
      "member_id",
    ],
    [
      "select board.member_id, board.rooms_sparked as count from web_v1.voice_seeding_leaderboard board where board.season_id = 'all' and board.rooms_sparked > 0 order by board.rooms_sparked desc, board.member_id asc limit 1000",
      "member_id",
    ],
  ]);
  if (
    /^select event_id, user_id, position from \( select event_id, user_id, row_number\(\) over \(partition by event_id order by created_at, coalesce\(legacy_id, id\), id\)::int as position from rsvps where event_id in \(\$\d+(?:, \$\d+)*\) and status = 'waitlisted' \) line where user_id = \$\d+$/.test(
      query,
    )
  )
    return "user_id";
  if (
    query.startsWith(rankedRosterPrefix) &&
    /^ \$1 \) line left join users on users\.id = line\.user_id(?: where (?:line\.status = \$2(?: and users\.username ilike \$3)?|users\.username ilike \$2))? order by (?:line\.position (?:asc|desc) nulls last,|line\.(?:status|updated_at) (?:asc|desc) ,) line\.user_id asc limit 100 offset \$\d+$/.test(
      query.slice(rankedRosterPrefix.length),
    )
  )
    return "user_id";
  if (
    /^select rsvps\.user_id as user_id, users\.username as username, count\(\*\)::int as count from rsvps inner join events on events\.id = rsvps\.event_id inner join users on users\.id = rsvps\.user_id left join profiles on profiles\.user_id = rsvps\.user_id where rsvps\.status = 'going' and events\.status in \('published', 'past'\) and users\.member = true and \(profiles\.leaderboard_opt_out is null or profiles\.leaderboard_opt_out = false\) and rsvps\.user_id <> all\(string_to_array\(\$\d+, ','\)\)( and events\.starts_at >= \$\d+ and events\.starts_at < \$\d+)?( and lower\(trim\(events\.game\)\) = \$\d+)? group by rsvps\.user_id, users\.username order by count\(\*\) desc, rsvps\.user_id asc( limit 100)?$/.test(
      query,
    )
  )
    return "user_id";
  if (
    /^select ranked\.user_id as user_id, ranked\.rank as rank from \( select grouped\.user_id as user_id, row_number\(\) over \(order by grouped\.count desc, grouped\.user_id asc\)::int as rank from \( select rsvps\.user_id as user_id, count\(\*\)::int as count from rsvps inner join events on events\.id = rsvps\.event_id inner join users on users\.id = rsvps\.user_id left join profiles on profiles\.user_id = rsvps\.user_id where rsvps\.status = 'going' and events\.status in \('published', 'past'\) and users\.member = true and \(profiles\.leaderboard_opt_out is null or profiles\.leaderboard_opt_out = false\) and rsvps\.user_id <> all\(string_to_array\(\$\d+, ','\)\)( and events\.starts_at >= \$\d+ and events\.starts_at < \$\d+)?( and lower\(trim\(events\.game\)\) = \$\d+)? group by rsvps\.user_id \) grouped \) ranked where ranked\.user_id = \$\d+$/.test(
      query,
    )
  )
    return "user_id";
  if (
    /^select ranked\.user_id as user_id, ranked\.username as username, ranked\.count as count, ranked\.rank as rank from \( select grouped\.user_id as user_id, grouped\.username as username, grouped\.count as count, row_number\(\) over \(order by grouped\.count desc, grouped\.user_id asc\)::int as rank from \( select rsvps\.user_id as user_id, users\.username as username, count\(\*\)::int as count from rsvps inner join events on events\.id = rsvps\.event_id inner join users on users\.id = rsvps\.user_id left join profiles on profiles\.user_id = rsvps\.user_id where rsvps\.status = 'going' and events\.status in \('published', 'past'\) and users\.member = true and \(profiles\.leaderboard_opt_out is null or profiles\.leaderboard_opt_out = false\) and rsvps\.user_id <> all\(string_to_array\(\$\d+, ','\)\)( and events\.starts_at >= \$\d+ and events\.starts_at < \$\d+)?( and lower\(trim\(events\.game\)\) = \$\d+)? group by rsvps\.user_id, users\.username \) grouped \) ranked where ranked\.rank between \$\d+ - 5 and \$\d+ \+ 5 order by ranked\.rank asc$/.test(
      query,
    )
  )
    return "user_id";
  return owners.get(query);
}
