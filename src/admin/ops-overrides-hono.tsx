import type { OpsOverridesPanel } from "./ops-overrides";
import { Shell } from "./pages/shell";

function Stored({ value, absent }: { value: string | null; absent: string }) {
  return value === null ? <em>{absent}</em> : <code>{value}</code>;
}

function Panel({ record, observedAt }: OpsOverridesPanel) {
  return (
    <Shell
      title="Operator overrides"
      audience="control-token holders only"
      stylesheet="/operator-overrides-theme.css"
    >
      <section class="ops-overrides">
        <p class="strap">Read-only · PUT API-only and security-gated</p>
        <h1>Operator overrides</h1>
        {record ? (
          <>
            <dl class="facts">
              <div>
                <dt>Record epoch</dt>
                <dd>{record.epoch}</dd>
              </div>
              <div>
                <dt>Reported enforcement</dt>
                <dd>{record.enforcement}</dd>
              </div>
              <div>
                <dt>Snapshot (UTC)</dt>
                <dd>
                  <time datetime={observedAt}>{observedAt}</time>
                </dd>
              </div>
            </dl>
            <p>This snapshot does not confirm runtime application.</p>
            {record.settings.every(({ override }) => override === null) ? (
              <p>No overrides are set.</p>
            ) : null}
            {record.settings.length ? (
              <table class="admin-table">
                <caption>Operator record</caption>
                <thead>
                  <tr>
                    <th scope="col">Setting</th>
                    <th scope="col">Override</th>
                    <th scope="col">Baseline</th>
                  </tr>
                </thead>
                <tbody>
                  {record.settings.map(({ name, override, baseline }) => (
                    <tr>
                      <th scope="row">
                        <code>{name}</code>
                      </th>
                      <td>
                        <Stored value={override} absent="not set" />
                      </td>
                      <td>
                        <Stored value={baseline} absent="not reported" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </>
        ) : (
          <div class="notice" role="status">
            <h2>Operator record unavailable</h2>
            <p>No cached record. Check bot availability; reload with your bearer header.</p>
          </div>
        )}
        <h2>Freshness and staleness</h2>
        <p>No auto-refresh; open tabs can be arbitrarily stale. Reload with your bearer header.</p>
        <p>
          Runtime polling is configured separately and this page cannot show whether it is on. When
          on, it polls every 15 seconds. The last-good limit of 300 seconds is checked only when a
          later poll completes, so an unrefreshed record can stay in effect longer; outages can
          delay updates.
        </p>
      </section>
    </Shell>
  );
}

export function OpsOverridesPage({ panel }: { panel?: OpsOverridesPanel }) {
  if (panel) return <Panel {...panel} />;
  return (
    <Shell title="Operator access required" audience="control-token holders only">
      <section>
        <h1>Operator access required</h1>
        <p>Control bearer required, not a Discord session. Never put tokens in URLs.</p>
      </section>
    </Shell>
  );
}
