import { JoinNotice } from "./join-notice-view";
import {
  MAX_DATE,
  MIN_DATE,
  OPEN_LOBBY_EXAMPLE,
  PLANNER_DESCRIPTION,
  PLANNER_ISLAND,
  PLANNER_JOIN,
  PLANNER_PATH,
  PLANNER_TITLE,
  PLAYER_LIMIT,
  REGIONS,
  overlapSummary,
  plannerPath,
  type SquadPlan,
} from "./timezone-planner";

export function TimezonePlanner({ plan }: { plan: SquadPlan }) {
  return (
    <article class="timezone-planner" data-timezone-planner>
      <header class="planner-intro">
        <h1>{PLANNER_TITLE}</h1>
        <p>{PLANNER_DESCRIPTION}</p>
      </header>

      <form action={PLANNER_PATH} method="get" class="planner-grid">
        <fieldset class="planner-panel">
          <legend>Squad regions</legend>
          <div class="planner-regions">
            {Array.from({ length: PLAYER_LIMIT }, (_, i) => (
              <label for={`planner-player-${i + 1}`}>
                Player {i + 1}
                {i > 1 ? " (optional)" : ""}
                <select id={`planner-player-${i + 1}`} name="region" required={i < 2}>
                  {i > 1 && <option value="">No player</option>}
                  {Object.entries(REGIONS).map(([key, { label }]) => (
                    <option value={key} selected={plan.regions[i] === key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <label for="planner-date">
            Game date <small>in Player 1’s time zone</small>
            <input
              id="planner-date"
              type="date"
              name="date"
              min={MIN_DATE}
              max={MAX_DATE}
              value={plan.date}
              required
            />
          </label>
          <button class="btn" type="submit">
            Update planner
          </button>
        </fieldset>

        <section class="planner-panel planner-overlap" aria-labelledby="planner-evening">
          <h2 id="planner-evening">Shared evening</h2>
          <p>
            Times when every player is between 6 PM and midnight. Windows are shown in Player 1’s
            time zone.
          </p>
          <p class="planner-window" data-overlap role="status">
            {overlapSummary(plan)}
          </p>
          <label for="planner-start">
            Start time <small>in Player 1’s time zone</small>
            <select id="planner-start" name="at">
              {[true, false].map((shared) => {
                const slots = plan.slots.filter((slot) => slot.shared === shared);
                return (
                  <optgroup
                    label={shared ? "Shared evening" : "Other times"}
                    hidden={!slots.length}
                  >
                    {slots.map(({ at, label }) => (
                      <option value={String(at / 1000)} selected={at === plan.at}>
                        {label}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
          </label>
          <dl class="planner-local-times">
            {Array.from({ length: PLAYER_LIMIT }, (_, i) => {
              const region = plan.regions[i];
              return (
                <div data-player={i} hidden={!region}>
                  <dt>{region ? REGIONS[region].label : ""}</dt>
                  <dd>{plan.localTimes[i] ?? ""}</dd>
                </div>
              );
            })}
          </dl>
        </section>
      </form>

      <section class="planner-panel" aria-labelledby="planner-discord">
        <h2 id="planner-discord">Discord timestamps</h2>
        <p>Paste a timestamp into Discord. It displays in each player’s local time.</p>
        <ul class="planner-timestamps">
          {plan.timestamps.map(({ style, label, code }) => (
            <li>
              <span>{label}</span>
              <code id={`planner-copy-${style}`}>{code}</code>
              <button type="button" command="--copy" commandfor={`planner-copy-${style}`} hidden>
                Copy {label.toLowerCase()}
              </button>
            </li>
          ))}
        </ul>
        <button type="button" command="--copy" commandfor="planner-copy-link" hidden>
          Copy squad link
        </button>
        <label for="planner-copy-link" data-share-field hidden>
          Squad link
          <input type="url" readonly id="planner-copy-link" />
        </label>
        <p data-copy-status role="status"></p>
      </section>

      <section class="planner-panel planner-lobby" aria-labelledby="planner-lobby">
        <div>
          <h2 id="planner-lobby">TWO Open Lobby</h2>
          <p>{OPEN_LOBBY_EXAMPLE.summary} (winter example)</p>
          <a data-example href={plannerPath(OPEN_LOBBY_EXAMPLE)}>
            Load this example
          </a>
        </div>
        <div class="planner-join">
          <JoinNotice />
          <div class="planner-links">
            <a class="btn" href={PLANNER_JOIN}>
              Join TWO Discord
            </a>
            <a href="/events">Browse events</a>
          </div>
        </div>
      </section>
      <script src={PLANNER_ISLAND} defer></script>
    </article>
  );
}
