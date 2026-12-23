import type { FC } from "hono/jsx";
import {
  DISCORD_JOIN_TESTID,
  EVENTS_EMPTY_COPY,
  EVENTS_EMPTY_ERROR_TESTID,
  EVENTS_EMPTY_GAP_ITEM_TESTID,
  EVENTS_EMPTY_GAP_LIST_TESTID,
  EVENTS_EMPTY_GAP_TESTID,
  EVENTS_EMPTY_NEVER_TESTID,
  EVENTS_EMPTY_SEARCH_TESTID,
  EVENTS_GAP_LIST_LIMIT,
  EVENTS_PARTIAL_COPY,
  EVENTS_PARTIAL_TESTID,
  EVENTS_RETRY_TESTID,
  EVENTS_SEARCH_CLEAR_EMPTY_TESTID,
  calendarUrl,
  cardTimeLabel,
  eventsSearchMissCopy,
  eventsSearchGameMissCopy,
  type CalendarState,
} from "../islands/contracts";
import { JoinNotice } from "../join-notice-view";
import type { PublicEvent } from "./reads";
import { rowZone } from "./pages-calendar-row";

export const EmptyNever: FC<{ inviteUrl: string; member: boolean }> = ({ inviteUrl, member }) => (
  <div data-testid={EVENTS_EMPTY_NEVER_TESTID}>
    <h2>{EVENTS_EMPTY_COPY.neverTitle}</h2>
    <p>{EVENTS_EMPTY_COPY.neverBody}</p>
    {member ? null : <JoinNotice />}
    <p>
      <a href={inviteUrl} data-testid={DISCORD_JOIN_TESTID}>
        {EVENTS_EMPTY_COPY.join}
      </a>
    </p>
  </div>
);

export const EmptyGap: FC<{ past: PublicEvent[]; zone: string }> = ({ past, zone }) => (
  <div data-testid={EVENTS_EMPTY_GAP_TESTID}>
    <h2>{EVENTS_EMPTY_COPY.gapTitle}</h2>
    {past.length > 0 ? (
      <>
        <h3>{EVENTS_EMPTY_COPY.gapListHeading}</h3>
        <ul data-testid={EVENTS_EMPTY_GAP_LIST_TESTID}>
          {past.slice(0, EVENTS_GAP_LIST_LIMIT).map((e) => (
            <li data-testid={EVENTS_EMPTY_GAP_ITEM_TESTID}>
              {e.status === "cancelled" ? e.title : <a href={`/e/${e.eventKey}`}>{e.title}</a>}{" "}
              <time datetime={e.startsAt.toISOString()}>
                {cardTimeLabel(e.startsAt, rowZone(e, zone))}
              </time>
            </li>
          ))}
        </ul>
        <p>
          <a href="/events/past">{EVENTS_EMPTY_COPY.pastArchive}</a>
        </p>
      </>
    ) : null}
  </div>
);

export const EmptyError: FC<{ url: string; inviteUrl: string; member: boolean }> = ({
  url,
  inviteUrl,
  member,
}) => (
  <div data-testid={EVENTS_EMPTY_ERROR_TESTID}>
    <h2>{EVENTS_EMPTY_COPY.errorTitle}</h2>
    <p>{EVENTS_EMPTY_COPY.errorBody}</p>
    {member ? null : <JoinNotice />}
    <div class="schedule-recovery-actions">
      <a href={url} data-testid={EVENTS_RETRY_TESTID}>
        {EVENTS_EMPTY_COPY.retry}
      </a>
      <a href={inviteUrl} data-testid={DISCORD_JOIN_TESTID}>
        {EVENTS_EMPTY_COPY.join}
      </a>
    </div>
  </div>
);

export const PartialSourceNotice: FC<{ url: string; inviteUrl: string; member: boolean }> = ({
  url,
  inviteUrl,
  member,
}) => (
  <div data-testid={EVENTS_PARTIAL_TESTID}>
    <p>{EVENTS_PARTIAL_COPY.notice}</p>
    {member ? null : <JoinNotice />}
    <div class="schedule-recovery-actions">
      <a href={url} data-testid={EVENTS_RETRY_TESTID}>
        {EVENTS_EMPTY_COPY.retry}
      </a>
      <a href={inviteUrl} data-testid={DISCORD_JOIN_TESTID}>
        {EVENTS_EMPTY_COPY.join}
      </a>
    </div>
  </div>
);

export const SearchMiss: FC<{ state: CalendarState; gameFilter?: string | null }> = ({
  state,
  gameFilter = null,
}) => (
  <div data-testid={EVENTS_EMPTY_SEARCH_TESTID}>
    <h2>
      {state.q.trim() !== ""
        ? EVENTS_EMPTY_COPY.searchMissTitle
        : "No upcoming events for this game."}
    </h2>
    <p>
      {gameFilter !== null
        ? state.q.trim() !== ""
          ? eventsSearchGameMissCopy(state.q, gameFilter)
          : `No upcoming events for “${gameFilter}”.`
        : eventsSearchMissCopy(state.q)}
    </p>
    {state.q.trim() !== "" ? (
      <>
        <p>{EVENTS_EMPTY_COPY.searchMissBody}</p>
        <p>
          <a
            href={calendarUrl({ ...state, q: "", page: 1 })}
            data-testid={EVENTS_SEARCH_CLEAR_EMPTY_TESTID}
          >
            {EVENTS_EMPTY_COPY.searchMissClear}
          </a>
        </p>
      </>
    ) : null}
    {gameFilter !== null ? (
      <p>
        <a href={calendarUrl({ ...state, game: "", page: 1 })}>
          {state.q.trim() !== "" ? "Search all games" : "Show all games"}
        </a>
      </p>
    ) : null}
  </div>
);
