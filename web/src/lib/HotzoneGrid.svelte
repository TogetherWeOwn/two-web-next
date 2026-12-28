<script lang="ts">
import { WEEKDAY_NAMES } from "../../../src/hotzones/weekday-names";

let {
  cells,
  caption,
  decimals = 0,
}: {
  cells: number[][];
  caption: string;
  decimals?: 0 | 1;
} = $props();

const labelled = $derived(`${caption} (hours in UTC)`);
const peak = $derived(Math.max(1, ...cells.flat()));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex: the wide table scrolls
  sideways on small screens, so keyboard users need the tab stop. -->
<div data-hotzone-scroll role="region" aria-label={labelled} tabindex={0}>
  <table>
    <caption>{labelled}</caption>
    <thead>
      <tr>
        <th scope="col">Day (UTC)</th>
        {#each { length: 24 }, hour (hour)}<th scope="col">{String(hour).padStart(2, "0")}</th>{/each}
      </tr>
    </thead>
    <tbody>
      {#each WEEKDAY_NAMES as day, weekday (day)}
        <tr>
          <th scope="row">{day}</th>
          {#each cells[weekday] as count, hour (hour)}
            <td data-heat={Math.ceil((count / peak) * 10)}>{count.toFixed(decimals)}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>
