import type { FC } from "hono/jsx";
import {
  EVENTS_LIST_HEADING_SR,
  EVENTS_LIST_TESTID,
  EVENTS_OUT_OF_RANGE_TESTID,
  EVENTS_PAGE_UNREADABLE_TESTID,
  EVENTS_PAGER_FIRST_COPY,
  EVENTS_PAGER_FIRST_TESTID,
  EVENTS_PAGER_LABEL,
  EVENTS_PAGER_LAST_COPY,
  EVENTS_PAGER_LAST_TESTID,
  EVENTS_PAGER_NEXT_COPY,
  EVENTS_PAGER_NEXT_TESTID,
  EVENTS_PAGER_PREV_COPY,
  EVENTS_PAGER_PREV_TESTID,
  EVENTS_PAGER_STATUS_TESTID,
  EVENTS_PAGER_TESTID,
  EVENTS_PAST_HIDE_COPY,
  EVENTS_PAST_LIST_HEADING,
  EVENTS_PAST_LIST_TESTID,
  EVENTS_PAST_TOGGLE_COPY,
  EVENTS_PAST_TOGGLE_TESTID,
  calendarSearching,
  calendarUrl,
  upcomingEventsOutOfRangeCopy,
  upcomingEventsPageStatusCopy,
  upcomingEventsPageUnreadableCopy,
  type CalendarState,
} from "../islands/contracts";
import type { PublicEvent } from "./reads";
import { CalCard } from "./pages-calendar-card";
import type { CalRow } from "./pages-calendar-row";

const PagerTurn: FC<{ state: CalendarState; page: number; testid: string; copy: string }> = ({
  state,
  page,
  testid,
  copy,
}) => (
  <a href={calendarUrl({ ...state, page })} data-testid={testid}>
    {copy}
  </a>
);

export const PastDrawer: FC<{
  state: CalendarState;
  past: PublicEvent[];
  zone: string;
  now: Date;
  showPast: boolean;
  member: boolean;
  inviteUrl: string;
  loginReturnTo: string | null;
}> = ({ state, past, zone, now, showPast, member, inviteUrl, loginReturnTo }) => (
  <>
    {showPast && past.length > 0 ? (
      <div>
        <h2>{EVENTS_PAST_LIST_HEADING}</h2>
        {state.past && !calendarSearching(state) ? (
          <p>
            <a
              href={calendarUrl({ ...state, past: false })}
              data-testid={EVENTS_PAST_TOGGLE_TESTID}
            >
              {EVENTS_PAST_HIDE_COPY}
            </a>
          </p>
        ) : null}
        <ul data-testid={EVENTS_PAST_LIST_TESTID}>
          {past.map((e) => (
            <CalCard
              e={e}
              zone={zone}
              now={now}
              isPast
              member={member}
              inviteUrl={inviteUrl}
              loginReturnTo={loginReturnTo}
            />
          ))}
        </ul>
      </div>
    ) : null}
    {!showPast && past.length > 0 ? (
      <p>
        <a href={calendarUrl({ ...state, past: true })} data-testid={EVENTS_PAST_TOGGLE_TESTID}>
          {EVENTS_PAST_TOGGLE_COPY}
        </a>
      </p>
    ) : null}
  </>
);

export const CalendarList: FC<{
  state: CalendarState;
  upcoming: CalRow[];
  past: PublicEvent[];
  zone: string;
  now: Date;
  totalPages: number;
  outOfRange: boolean;
  pageUnreadable: boolean;
  showPast: boolean;
  member: boolean;
  inviteUrl: string;
  loginReturnTo: string | null;
}> = ({
  state,
  upcoming,
  past,
  zone,
  now,
  totalPages,
  outOfRange,
  pageUnreadable,
  showPast,
  member,
  inviteUrl,
  loginReturnTo,
}) => (
  <div>
    {outOfRange ? (
      <p role="status" data-testid={EVENTS_OUT_OF_RANGE_TESTID}>
        {upcomingEventsOutOfRangeCopy(state.page, totalPages)}
      </p>
    ) : pageUnreadable ? (
      <p data-testid={EVENTS_PAGE_UNREADABLE_TESTID}>
        {upcomingEventsPageUnreadableCopy(state.page)}
      </p>
    ) : null}
    <h2 class="sr-only">{EVENTS_LIST_HEADING_SR}</h2>
    <ul data-testid={EVENTS_LIST_TESTID}>
      {upcoming.map((e) => (
        <CalCard
          e={e}
          zone={zone}
          now={now}
          isPast={false}
          q={state.q}
          member={member}
          inviteUrl={inviteUrl}
          loginReturnTo={loginReturnTo}
        />
      ))}
    </ul>
    {totalPages > 1 || outOfRange || pageUnreadable ? (
      <nav aria-label={EVENTS_PAGER_LABEL} data-testid={EVENTS_PAGER_TESTID}>
        {state.page > 1 && (totalPages > 1 || outOfRange) ? (
          <>
            <PagerTurn
              state={state}
              page={1}
              testid={EVENTS_PAGER_FIRST_TESTID}
              copy={EVENTS_PAGER_FIRST_COPY}
            />{" "}
          </>
        ) : null}
        {state.page > 1 ? (
          <PagerTurn
            state={state}
            page={outOfRange ? Math.min(state.page - 1, totalPages) : state.page - 1}
            testid={EVENTS_PAGER_PREV_TESTID}
            copy={EVENTS_PAGER_PREV_COPY}
          />
        ) : null}{" "}
        <span role="status" data-testid={EVENTS_PAGER_STATUS_TESTID}>
          {upcomingEventsPageStatusCopy(state.page, totalPages)}
        </span>{" "}
        {state.page < totalPages ? (
          <PagerTurn
            state={state}
            page={state.page + 1}
            testid={EVENTS_PAGER_NEXT_TESTID}
            copy={EVENTS_PAGER_NEXT_COPY}
          />
        ) : null}
        {totalPages > 1 && state.page < totalPages ? (
          <>
            {" "}
            <PagerTurn
              state={state}
              page={totalPages}
              testid={EVENTS_PAGER_LAST_TESTID}
              copy={EVENTS_PAGER_LAST_COPY}
            />
          </>
        ) : null}
      </nav>
    ) : null}
    <PastDrawer
      state={state}
      past={past}
      zone={zone}
      now={now}
      showPast={showPast}
      member={member}
      inviteUrl={inviteUrl}
      loginReturnTo={loginReturnTo}
    />
  </div>
);
