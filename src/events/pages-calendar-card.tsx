import type { FC } from "hono/jsx";
import {
  EVENTS_EMPTY_COPY,
  EVENT_CANCELLED_TESTID,
  EVENT_CARD_HOST_TESTID,
  EVENT_CARD_TESTID,
  EVENT_DISCORD_RSVP_TESTID,
  EVENT_DRAFT_TESTID,
  EVENT_ONGOING_TESTID,
  SCHEDULE_AVAILABILITY_TESTID,
  SPOTS_LEFT_TESTID,
  cardDayLabel,
  cardTimeLabel,
  wallDateIso,
  existingResponsesText,
  goingCountText,
  loginUrl,
  spotsLeftText,
  wallTimeHm,
} from "../islands/contracts";
import { JoinNotice } from "../join-notice-view";
import { effectiveZone } from "./date-format";
import { ONGOING_COPY } from "./ongoing";
import { ScheduleDate } from "./pages-shared";
import { searchContext } from "./search-context";
import { matchQuery } from "./search-query";
import {
  type CalRow,
  isTransient,
  rowAvailability,
  rowKey,
  rowLocation,
  rowTitle,
  rowZone,
} from "./pages-calendar-row";

const DESCRIPTION_LIMIT = 240;

export const CalCard: FC<{
  e: CalRow;
  zone: string;
  now?: Date;
  isPast: boolean;
  q?: string;
  member: boolean;
  inviteUrl: string;
  loginReturnTo: string | null;
}> = ({ e, zone, now = new Date(), isPast, q = "", member, inviteUrl, loginReturnTo }) => {
  const tz = effectiveZone(rowZone(e, zone));
  const transient = isTransient(e);
  const cancelled = !transient && e.status === "cancelled";
  const availability = rowAvailability(e, now, isPast);
  const host = transient ? "" : (e.organizer_name ?? "").trim();
  const startDay = wallDateIso(e.startsAt, tz);
  const endDay = e.endsAt ? wallDateIso(e.endsAt, tz) : null;
  const descriptionPoints = [...(e.description ?? "")];
  const query = isPast ? "" : (matchQuery(q) ?? "");
  const title = query ? (
    <span>
      {searchContext(rowTitle(e), query).map((part) =>
        part.match ? <mark>{part.text}</mark> : part.text,
      )}
    </span>
  ) : (
    rowTitle(e)
  );
  const passage = query
    ? searchContext(e.description ?? "", query, true).map((part) =>
        part.match ? <mark>{part.text}</mark> : part.text,
      )
    : null;
  return (
    <li>
      <article
        class="schedule-row"
        id={`event-${rowKey(e)}`}
        data-event-key={rowKey(e)}
        data-testid={EVENT_CARD_TESTID}
        tabindex={-1}
      >
        <ScheduleDate date={e.startsAt} zone={tz} />
        <div class="schedule-info">
          <h3>
            {transient || e.status === "cancelled" ? (
              title
            ) : (
              <a href={`/e/${e.eventKey}`}>{title}</a>
            )}
          </h3>
          {!transient && e.game ? <p>{e.game}</p> : null}
          {host !== "" ? <p data-testid={EVENT_CARD_HOST_TESTID}>Hosted by {host}</p> : null}
          {!transient && e.status === "draft" ? (
            <>
              {" "}
              <span class="schedule-badge" data-testid={EVENT_DRAFT_TESTID}>
                Draft
              </span>{" "}
            </>
          ) : null}
          {!transient && e.status === "cancelled" ? (
            <>
              {" "}
              <span class="schedule-badge" data-testid={EVENT_CANCELLED_TESTID}>
                Cancelled
              </span>{" "}
            </>
          ) : null}
          {availability?.ongoing ? (
            <>
              {" "}
              <span class="schedule-badge" data-testid={EVENT_ONGOING_TESTID}>
                {ONGOING_COPY}
              </span>{" "}
            </>
          ) : null}
          <p>
            <time datetime={e.startsAt.toISOString()}>{cardTimeLabel(e.startsAt, tz)}</time>
            {e.endsAt ? (
              <>
                {" · "}
                <time datetime={e.endsAt.toISOString()}>
                  {(endDay !== startDay
                    ? `${cardDayLabel(e.endsAt, tz)}${endDay!.slice(0, -6) !== startDay.slice(0, -6) ? ` ${endDay!.slice(0, -6)}` : ""}, `
                    : "") + wallTimeHm(e.endsAt, tz)}
                </time>
              </>
            ) : null}{" "}
            <span>{tz}</span>
            {rowLocation(e) ? (
              <>
                {" · "}
                <span>{rowLocation(e)}</span>
              </>
            ) : null}
          </p>
          {descriptionPoints.length > DESCRIPTION_LIMIT ? (
            <details class="schedule-text">
              <summary>
                <span class="schedule-excerpt">
                  {passage ?? `${descriptionPoints.slice(0, DESCRIPTION_LIMIT).join("")}…`}
                  <br />
                </span>
                Full description
              </summary>
              <p>{e.description}</p>
            </details>
          ) : e.description ? (
            <p class="schedule-text">{passage ?? e.description}</p>
          ) : null}
        </div>
        <div class="schedule-actions">
          {!transient ? (
            <span class="schedule-attendance">
              <span data-testid="event-going-count">
                {cancelled
                  ? existingResponsesText(e.goingCount)
                  : goingCountText(e.goingCount, e.capacity)}
                {!cancelled &&
                !isPast &&
                availability?.state !== "past" &&
                e.capacity !== null &&
                e.goingOccupancy >= e.capacity ? (
                  <>
                    {" · "}
                    <span data-testid={SPOTS_LEFT_TESTID}>
                      {spotsLeftText(e.goingOccupancy, e.capacity)}
                    </span>
                  </>
                ) : null}
              </span>
              {!cancelled && availability && availability.state !== "full" ? (
                <>
                  {" · "}
                  <span data-testid={SCHEDULE_AVAILABILITY_TESTID}>{availability.text}</span>
                </>
              ) : null}
            </span>
          ) : availability ? (
            <span class="schedule-attendance" data-testid={SCHEDULE_AVAILABILITY_TESTID}>
              {availability.text}
            </span>
          ) : null}{" "}
          {isPast || member || cancelled ? null : <JoinNotice />}
          {isPast ? null : transient ? (
            <a href={inviteUrl} data-testid={EVENT_DISCORD_RSVP_TESTID}>
              {EVENTS_EMPTY_COPY.discordRsvp}
            </a>
          ) : member || cancelled ? null : (
            <a href={loginUrl(loginReturnTo)} data-testid="signin">
              {EVENTS_EMPTY_COPY.signIn}
            </a>
          )}
        </div>
      </article>
    </li>
  );
};
