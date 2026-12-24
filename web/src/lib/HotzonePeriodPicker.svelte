<script lang="ts">
let {
  action,
  season,
  shortcuts,
}: { action: string; season: string; shortcuts: { month: string; quarter: string } } = $props();
</script>

<section aria-labelledby="hotzone-period-heading">
  <h2 id="hotzone-period-heading">Choose a period</h2>
  <form method="get" {action}>
    <label for="hotzone-season">Period</label>
    <input
      type="text"
      id="hotzone-season"
      name="season"
      value={season}
      aria-describedby="hotzone-season-help"
    />
    <button type="submit">Apply</button>
    <p id="hotzone-season-help">
      Enter all for all available data, a year such as 2026, a month such as 2026-02, or a
      quarter such as 2026-Q2. Shortcuts use UTC.
    </p>
  </form>
  <p>
    <a href={`${action}?season=${shortcuts.month}`}>This month</a> ·
    <a href={`${action}?season=${shortcuts.quarter}`}>This quarter</a> ·
    <a href={action}>All available data</a>
  </p>
</section>
