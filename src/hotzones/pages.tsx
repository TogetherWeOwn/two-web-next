import type { FC } from "hono/jsx";
import { Layout, RecoveryShell, SiteFooter, SiteHeader } from "../pages";
import { SupportReference } from "../error-pages";
import { canonicalUrl } from "../seo";
import type { HeatGrid } from "./aggregates";
import { HOTZONE_SIGNALS, WEEKDAY_NAMES } from "./aggregates";
import type { HotzoneSignal } from "./aggregates";
import { GAMES_NOT_MEASURED } from "./games";
import { utcPeriodShortcuts } from "./season";
import type { VoiceHours } from "./voice";

const HOURS = Array.from({ length: 24 }, (_, h) => h);

const Grid: FC<{ cells: HeatGrid; caption: string }> = ({ cells, caption }) => {
  const labelled = `${caption} (hours in UTC)`;
  return (
    <div data-hotzone-scroll role="region" aria-label={labelled} tabindex={0}>
      <table>
        <caption>{labelled}</caption>
        <thead>
          <tr>
            <th scope="col">Day (UTC)</th>
            {HOURS.map((h) => (
              <th scope="col">{String(h).padStart(2, "0")}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {WEEKDAY_NAMES.map((day, weekday) => (
            <tr>
              <th scope="row">{day}</th>
              {HOURS.map((h) => (
                <td>{cells[weekday]![h]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export const renderHotzoneGrid = (cells: HeatGrid, caption: string) =>
  (<Grid cells={cells} caption={caption} />).toString();

const day = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

const Voice: FC<{ hours: VoiceHours }> = ({ hours }) => {
  if (hours.state === "unavailable") return <p>Voice activity is unavailable right now.</p>;
  if (hours.state === "counting")
    return <p>Not enough data yet. We show this after four full weeks of voice activity.</p>;
  return (
    <>
      <p>
        Average number of people in voice during each hour, over the four weeks to{" "}
        {day.format(new Date(hours.through))}. The period you choose does not change it.
      </p>
      <Grid cells={hours.cells} caption="Average number of people in voice" />
    </>
  );
};

export const renderVoiceHours = (hours: VoiceHours) => (<Voice hours={hours} />).toString();

const PeriodPicker: FC<{ action: string; season: string }> = ({ action, season }) => {
  const { month, quarter } = utcPeriodShortcuts();
  return (
    <section aria-labelledby="hotzone-period-heading">
      <h2 id="hotzone-period-heading">Choose a period</h2>
      <form method="get" action={action}>
        <label for="hotzone-season">Period</label>{" "}
        <input
          type="text"
          id="hotzone-season"
          name="season"
          value={season}
          aria-describedby="hotzone-season-help"
        />{" "}
        <button type="submit">Apply</button>
        <p id="hotzone-season-help">
          Enter all for all available data, a year such as 2026, a month such as 2026-02, or a
          quarter such as 2026-Q2. Shortcuts use UTC.
        </p>
      </form>
      <p>
        <a href={`${action}?season=${month}`}>This month</a> ·{" "}
        <a href={`${action}?season=${quarter}`}>This quarter</a> ·{" "}
        <a href={action}>All available data</a>
      </p>
    </section>
  );
};

export const renderPeriodPicker = (action: string, season: string) =>
  (<PeriodPicker action={action} season={season} />).toString();

export const HotzonesIndexPage: FC<{
  appUrl: string;
  season: string;
  joins: HeatGrid;
  joinsTotal: number;
  eventCount: number;
  voice: VoiceHours;
  retentionNote?: string | null;
}> = ({ appUrl, season, joins, joinsTotal, eventCount, voice, retentionNote }) => {
  const qs = season === "all" ? "" : `?season=${season}`;
  return (
    <Layout
      title="Hot zones — Together We Own"
      canonical={canonicalUrl(appUrl, `/hotzones${qs}`)}
      shareDescription="When the community is most active, by hour and weekday."
      robots="noindex, follow"
      theme="schedule"
    >
      <SiteHeader active="events" loginReturnTo={`/hotzones${qs}`}>
        <a class="btn" href="/join">
          Open Discord
        </a>
      </SiteHeader>
      <main class="events-page" id="main" tabindex={-1}>
        <p class="strap">Activity rhythms</p>
        <h1>Hot zones</h1>
        <p>
          Aggregate activity by hour and weekday for season {season}: {joinsTotal} joins across{" "}
          {eventCount} scheduled gatherings.
        </p>
        <p>
          Successful joins only (added or already a member); denied, error and degraded attempts
          never count.
        </p>
        {retentionNote ? <p>{retentionNote}</p> : null}
        <PeriodPicker action="/hotzones" season={season} />
        <nav aria-label="Signals">
          <ul>
            <li>
              <a href={`/hotzones/joins${qs}`}>Joins heatmap</a>
            </li>
            <li>
              <a href={`/hotzones/voice${qs}`}>Voice heatmap</a>
            </li>
            <li>
              <a href={`/hotzones/games${qs}`}>Games heatmap</a>
            </li>
          </ul>
        </nav>
        <section aria-labelledby="hotzones-joins-heading">
          <h2 id="hotzones-joins-heading">
            <a href={`/hotzones/joins${qs}`}>Joins</a>
          </h2>
          <Grid cells={joins} caption={`Join activity for season ${season}`} />
        </section>
        <section aria-labelledby="hotzones-voice-heading">
          <h2 id="hotzones-voice-heading">
            <a href={`/hotzones/voice${qs}`}>Voice</a>
          </h2>
          <Voice hours={voice} />
        </section>
        <section aria-labelledby="hotzones-games-heading">
          <h2 id="hotzones-games-heading">
            <a href={`/hotzones/games${qs}`}>Games</a>
          </h2>
          <p>{GAMES_NOT_MEASURED}</p>
        </section>
      </main>
      <SiteFooter />
    </Layout>
  );
};

type SignalData =
  | {
      signal: "joins";
      cells: HeatGrid;
      total: number;
      eventCount: number;
      retentionNote: string | null;
    }
  | { signal: "voice"; voice: VoiceHours }
  | { signal: "games" };

export const HotzoneSignalPage: FC<{ appUrl: string; season: string; data: SignalData }> = ({
  appUrl,
  season,
  data,
}) => {
  const { signal } = data;
  const qs = season === "all" ? "" : `?season=${season}`;
  const path = `/hotzones/${signal}${qs}`;
  return (
    <Layout
      title={`${signal} hot zone — Together We Own`}
      canonical={canonicalUrl(appUrl, path)}
      shareDescription={`When ${signal} activity peaks, by hour and weekday.`}
      robots="noindex, follow"
      theme="schedule"
    >
      <SiteHeader active="events" loginReturnTo={path}>
        <a class="btn" href="/join">
          Open Discord
        </a>
      </SiteHeader>
      <main class="events-page" id="main" tabindex={-1}>
        <p class="strap">Activity rhythms</p>
        <h1>{signal} hot zone</h1>
        {data.signal === "joins" ? (
          <>
            <p>
              Join activity for season {season}: {data.total} joins across {data.eventCount}{" "}
              scheduled gatherings.
            </p>
            <p>
              Successful joins only (added or already a member); denied, error and degraded attempts
              never count.
            </p>
            {data.retentionNote ? <p>{data.retentionNote}</p> : null}
          </>
        ) : null}
        <PeriodPicker action={`/hotzones/${signal}`} season={season} />
        <p>
          <a href={`/hotzones${qs}`}>All hot zones</a> · <a href={`/hotzones/joins${qs}`}>joins</a>{" "}
          · <a href={`/hotzones/voice${qs}`}>voice</a> · <a href={`/hotzones/games${qs}`}>games</a>
        </p>
        {data.signal === "joins" ? (
          <Grid cells={data.cells} caption={`Join activity for season ${season}`} />
        ) : data.signal === "voice" ? (
          <Voice hours={data.voice} />
        ) : (
          <p>{GAMES_NOT_MEASURED}</p>
        )}
      </main>
      <SiteFooter />
    </Layout>
  );
};

const capitalize = (signal: HotzoneSignal) => signal.charAt(0).toUpperCase() + signal.slice(1);

const HotzoneRecoveryNav: FC = () => (
  <nav aria-label="Hot zone signals">
    <ul>
      {HOTZONE_SIGNALS.map((signal) => (
        <li>
          <a href={`/hotzones/${signal}`} data-testid={`error-hotzone-${signal}`}>
            {capitalize(signal)} heatmap
          </a>
        </li>
      ))}
    </ul>
  </nav>
);

const HotzoneRecoveryActions: FC = () => (
  <p class="recovery-actions">
    <a class="btn" href="/hotzones" data-testid="error-hotzones">
      Browse all hot zones
    </a>{" "}
    <a href="/" data-testid="error-home">
      Back to the homepage
    </a>
  </p>
);

export const HotzoneBadSeasonPage: FC<{ supportReference?: string }> = ({ supportReference }) => (
  <RecoveryShell
    code="400"
    title="Check your request"
    headingId="error-heading"
    robots="noindex, nofollow"
  >
    <p class="lead">
      That season did not match. Use all for every season, a year like 2026, a month like 2026-09,
      or a quarter like 2026-Q3.
    </p>
    <HotzoneRecoveryActions />
    <HotzoneRecoveryNav />
    <SupportReference reference={supportReference} />
  </RecoveryShell>
);

export const HotzoneSignalNotFoundPage: FC<{ supportReference?: string }> = ({
  supportReference,
}) => (
  <RecoveryShell
    code="404"
    title="We cannot find that page"
    headingId="error-heading"
    robots="noindex, nofollow"
  >
    <p class="lead">
      Unknown hot zone signal. The signals are joins, voice and games — pick one below, or browse
      every hot zone.
    </p>
    <HotzoneRecoveryActions />
    <HotzoneRecoveryNav />
    <SupportReference reference={supportReference} />
  </RecoveryShell>
);
