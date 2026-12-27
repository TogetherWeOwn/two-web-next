<script lang="ts">
import { rsvpActionHref } from "../../../src/events/attendee-paths";
import { eventJoinHref } from "../../../src/events/campaign-links";
import type { KitEventDetailModel } from "../../../src/events/kit-detail";
import {
  EVENT_FULL_TESTID,
  RSVP_BUTTON_ISLAND,
  RSVP_CHECK_TESTID,
  RSVP_CLOSED_TESTID,
  RSVP_CONFIRMED_TESTID,
  RSVP_COPY,
  RSVP_GOING_TESTID,
  RSVP_MAYBE_TESTID,
  RSVP_NOT_GOING_TESTID,
  RSVP_PAUSED_TESTID,
  RSVP_SYNCED_TESTID,
  RSVP_SYNCING_TESTID,
  RSVP_WITHDRAW_TESTID,
  WAITLIST_CLAIM_TESTID,
  WAITLIST_JOIN_TESTID,
  WAITLIST_LEAVE_TESTID,
  WAITLIST_POSITION_TESTID,
  loginUrl,
  rsvpClosedCopy,
  rsvpFullCapCopy,
  waitlistPositionCopy,
} from "../../../src/islands/contracts";

let { model }: { model: KitEventDetailModel } = $props();
const answer = $derived(model.answer);
const full = $derived(model.capacity !== null && model.goingOccupancy >= model.capacity);
const going = $derived(answer?.status === "going");
const waitlisted = $derived(answer?.status === "waitlisted");
const soft = $derived(answer?.status === "maybe" || answer?.status === "not_going");
</script>

{#snippet button(testid: string, action: string, copy: string)}
  <button type="submit" name="status" value={action} data-testid={testid} data-action={action}>{copy}</button>
{/snippet}

<section
  data-island={RSVP_BUTTON_ISLAND}
  data-event-key={model.eventKey}
  data-login-url={loginUrl(model.joinReturnTo)}
  data-capacity={model.capacity ?? undefined}
  data-full={full ? "true" : "false"}
  data-paused={model.rsvpOpen ? "false" : "true"}
  aria-label="RSVP"
>
  {#if model.rsvpClosed}
    <p role="status" data-testid={RSVP_CLOSED_TESTID}>{rsvpClosedCopy(model.rsvpClosed)}</p>
  {:else if !model.viewerMember}
    <a href={eventJoinHref("/auth/discord", model.joinReturnTo, model.joinSource)}>{RSVP_COPY.guestCta}</a>
  {:else}
    <form method="post" action={rsvpActionHref(model.eventKey, model.attendeesPaging.page)} data-rsvp-form>
      {#if !model.rsvpOpen}
        <p role="status" data-testid={RSVP_PAUSED_TESTID}>{RSVP_COPY.paused}</p>
      {/if}
      {#if going}
        <p role="status" tabindex="-1" data-testid={RSVP_CONFIRMED_TESTID}>
          <span aria-hidden="true" data-testid={RSVP_CHECK_TESTID}>✓{" "}</span>{RSVP_COPY.confirmed}
        </p>
        {@render button(RSVP_WITHDRAW_TESTID, "withdraw", RSVP_COPY.withdraw)}
      {:else if waitlisted}
        <p role="status" tabindex="-1" data-testid={WAITLIST_POSITION_TESTID}>{waitlistPositionCopy(model.waitlistPosition)}</p>
        {#if model.rsvpOpen && !full}
          {@render button(WAITLIST_CLAIM_TESTID, "going", RSVP_COPY.waitlistClaim)}
        {/if}
        {@render button(WAITLIST_LEAVE_TESTID, "withdraw", RSVP_COPY.waitlistLeave)}
      {:else if soft}
        <p
          role="status"
          tabindex="-1"
          data-testid={answer?.status === "maybe" ? RSVP_MAYBE_TESTID : RSVP_NOT_GOING_TESTID}
        >{answer?.status === "maybe" ? RSVP_COPY.maybe : RSVP_COPY.notGoing}</p>
        {#if model.rsvpOpen && full}
          {@render button(WAITLIST_JOIN_TESTID, "waitlisted", RSVP_COPY.waitlistJoin)}
        {:else if model.rsvpOpen}
          {@render button(RSVP_GOING_TESTID, "going", RSVP_COPY.cta)}
        {/if}
        {@render button(RSVP_WITHDRAW_TESTID, "withdraw", RSVP_COPY.withdraw)}
      {:else if model.rsvpOpen && full}
        <p role="status" data-testid={EVENT_FULL_TESTID}>{RSVP_COPY.full} {rsvpFullCapCopy(model.capacity!)}</p>
        {@render button(WAITLIST_JOIN_TESTID, "waitlisted", RSVP_COPY.waitlistJoin)}
      {:else if model.rsvpOpen}
        {@render button(RSVP_GOING_TESTID, "going", RSVP_COPY.cta)}
      {/if}
      {#if going || waitlisted}
        {#if answer?.syncedToDiscordAt}
          <p data-testid={RSVP_SYNCED_TESTID}>{RSVP_COPY.synced}</p>
        {:else}
          <p role="status" data-testid={RSVP_SYNCING_TESTID}>{RSVP_COPY.syncing}</p>
        {/if}
      {/if}
    </form>
  {/if}
</section>
