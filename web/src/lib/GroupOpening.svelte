<script lang="ts">
import type { GroupOpening } from "../../../src/games/group-opening";

let { name, group }: { name: string; group: GroupOpening } = $props();

const utc = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const at = (iso: string) => `${utc.format(new Date(iso))} UTC`;
</script>

<section class="group-opening" aria-labelledby="group-opening">
  <h2 id="group-opening">Players for {name}</h2>
  {#if group.state === "open"}
    <p>
      <strong>{group.title}</strong>: a {group.platform} group for {name}, starting
      <time datetime={group.startsAt}>{at(group.startsAt)}</time>. The host approved this opening.
    </p>
    <p>
      {group.open} of {group.places} places open as of <time datetime={group.checkedAt}>{at(group.checkedAt)}</time>.
      The site holds no place. Discord confirms or refuses your place when you join.
    </p>
    <p class="muted">Joining needs a Discord account and membership in the TWO server.</p>
    <p><a href={group.destination}>Open the {name} group in Discord</a></p>
  {:else if group.state === "full"}
    <p>
      <strong>{group.title}</strong> ({group.platform}) is full as of
      <time datetime={group.checkedAt}>{at(group.checkedAt)}</time>. No place is open.
    </p>
  {:else}
    <p>No open group is listed for {name}.</p>
  {/if}
</section>

<style>
  .group-opening {
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
    padding: 1rem;
    overflow-wrap: anywhere;
    margin-block-end: 1rem;
  }
  h2, p { margin: 0 0 0.75rem; }
  p:last-child { margin-block-end: 0; }
</style>
