<script lang="ts">
import { eventJoinHref } from "../../../src/events/campaign-links";
import type { KitEventDetailModel } from "../../../src/events/kit-detail";
import { listedSignUpCountText } from "../../../src/islands/contracts-going-count";

let { model }: { model: KitEventDetailModel } = $props();
const ended = $derived(model.isEnded);
const paging = $derived(model.attendeesPaging);
const paged = $derived(Boolean(paging.prevHref || paging.nextHref));
const heading = $derived(ended ? "Signed up" : "Who's going");
const noun = $derived(ended ? "sign-ups" : "attendees");
const guestCount = $derived(
  model.goingCount > 0
    ? `${ended ? listedSignUpCountText(model.goingCount) : `${model.goingCount} going`} —`
    : ended
      ? "No sign-ups are listed."
      : "No one is listed as going yet.",
);
</script>

{#if model.attendees.length > 0 || (model.viewerMember && paging.page > 1)}
  <section
    aria-labelledby="event-attendees-heading"
    data-testid="event-attendees"
    data-island={ended ? undefined : "attendees-live"}
  >
    <h2 id="event-attendees-heading">{heading}{paged ? "" : ` (${model.attendees.length})`}</h2>
    {#if model.attendees.length > 0}
      <ul class="event-attendee-grid">
        {#each model.attendees as attendee}
          <li>
            <span class="event-attendee-mark" aria-hidden="true">{Array.from(attendee.name)[0]}</span>
            <a href="/members/{encodeURIComponent(attendee.id)}">{attendee.name}</a>
          </li>
        {/each}
      </ul>
    {:else}
      <p>There are no more {noun} on this page.</p>
    {/if}
    {#if paged}
      <nav class="event-attendees-pagination" aria-label={ended ? "Sign-up pages" : "Attendee pages"}>
        {#if paging.prevHref}
          <a href={paging.prevHref} rel="prev" data-testid="event-attendees-prev">← Previous {noun}</a>
        {/if}
        <span data-testid="event-attendees-current-page" aria-current="page">Page {paging.page}</span>
        {#if paging.nextHref}
          <a href={paging.nextHref} rel="next" data-testid="event-attendees-next">Next {noun} →</a>
        {/if}
      </nav>
    {/if}
    <p>
      {ended ? "Sign-ups" : "Attendees"} shown at page load.
      <a href={model.attendeesRefreshHref} data-testid="event-attendees-refresh">Refresh {noun}</a>.
    </p>
  </section>
{:else}
  <section
    aria-labelledby="event-roster-heading"
    data-testid={model.viewerMember
      ? "event-roster-empty"
      : model.showJoinPitch
        ? "event-roster-guest-nudge"
        : "event-roster-members-only"}
  >
    <h2 id="event-roster-heading">{heading}{model.viewerMember ? " (0)" : ""}</h2>
    {#if model.viewerMember}
      <p>{ended ? "No sign-ups are listed." : "No one is listed as going yet."}</p>
    {:else if model.showJoinPitch}
      <p>
        {guestCount}
        <a href={eventJoinHref("/auth/discord", model.joinReturnTo, model.joinSource)}>sign in to {ended ? "see who signed up" : "see who's in"}</a>.
      </p>
    {:else}
      <p>
        Members only —
        <a href={eventJoinHref("/join", model.joinReturnTo, model.joinSource)}>join the Discord</a>
        to see {ended ? "who signed up" : "who's in"}.
      </p>
    {/if}
  </section>
{/if}
