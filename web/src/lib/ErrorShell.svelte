<script lang="ts">
import Shell from "#lib/Shell.svelte";
import type { SuggestedEvent } from "../../../src/events/suggestions";
import { kitErrorCopy, type KitErrorStatus } from "../../../src/kit-errors";

let {
  code,
  supportReference,
  adminBack,
  returnTo,
  suggestions,
  ownProfileOnly = false,
  offerUnavailable = false,
}: {
  code: KitErrorStatus;
  supportReference?: string;
  adminBack?: { href: string; label: string } | null;
  returnTo?: { href: string; label: string };
  suggestions?: SuggestedEvent[];
  ownProfileOnly?: boolean;
  offerUnavailable?: boolean;
} = $props();

const recoverOffer = $derived(code === 404 && offerUnavailable);
const copy = $derived(
  recoverOffer
    ? {
        code: "404",
        title: "This offer is no longer available",
        lead: "Browse current game deals for other verified offers.",
      }
    : ownProfileOnly
      ? {
          code: "403",
          title: "Only your own profile",
          lead: "You can only edit your own profile — this save was refused and nothing was changed. Head back to your profile and try again from there.",
        }
      : kitErrorCopy(code),
);

const OUTAGE_CODES: KitErrorStatus[] = [403, 429, 500, 503];
const isOutage = $derived(OUTAGE_CODES.includes(code) && !ownProfileOnly);
</script>

{#snippet outageAccount()}
  <div>
    <span class="account-caption">Welcome, guest</span>
    <a class="btn" href="/join" data-testid="signin">Open Discord</a>
  </div>
{/snippet}

{#snippet eventSearch()}
  <form action="/events" method="get" role="search" class="error-events-search">
    <label for="error-events-search">Search events</label>
    <div>
      <input
        id="error-events-search"
        name="q"
        type="search"
        placeholder="Search events…"
        autocomplete="off"
        data-testid="error-events-search"
      />
      <button type="submit" class="btn" data-testid="error-events-search-submit">
        Search events
      </button>
    </div>
  </form>
{/snippet}

{#snippet happeningSoon(events: SuggestedEvent[])}
  <section
    class="recovery-events"
    aria-labelledby="error-events-heading"
    data-testid="error-event-suggestions"
  >
    <h2 id="error-events-heading">Happening soon</h2>
    {#if events.length}
      <ul class="facts">
        {#each events as event (event.key)}
          <li class="card">
            <a href="/e/{encodeURIComponent(event.key)}" data-testid="error-event-suggestion">{event.title}</a>
            <p>
              <time datetime={event.startsAt.toISOString()}>{event.startsAt.toISOString().slice(0, 16).replace("T", " ")} UTC</time>
              {#if event.location}· {event.location}{/if}
            </p>
          </li>
        {/each}
      </ul>
    {:else}
      <p data-testid="error-events-empty">Nothing is on the calendar right now — check back soon.</p>
    {/if}
  </section>
{/snippet}

<Shell
  title={copy.title}
  robots="noindex, nofollow"
  theme="home"
  accountChrome={isOutage ? outageAccount : undefined}
>
  <section class="hero recovery-hero" aria-labelledby="error-heading">
    <div class="hero-detail hero-detail-left" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <div class="hero-detail hero-detail-right" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <p class="recovery-code" aria-hidden="true">{copy.code}</p>
    <h1 id="error-heading">{copy.title}</h1>
    <p class="lead">{copy.lead}</p>
    {#if recoverOffer}
      <p class="recovery-actions">
        <a class="btn" href="/deals">Browse current deals</a>
      </p>
    {:else if ownProfileOnly}
      <p class="recovery-actions">
        <a class="btn" href="/profile" data-testid="error-own-profile">Back to your profile</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 413}
      <p>The refused request was not saved, so you will need to enter it again.</p>
      <p class="recovery-actions">
        {#if returnTo}
          <a class="btn" href={returnTo.href} data-testid="error-return">{returnTo.label}</a>
        {/if}
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 404}
      <p class="recovery-actions">
        <a class="btn" href="/join" data-testid="error-join">Join with Discord</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
      {#if suggestions}
        {@render happeningSoon(suggestions)}
      {/if}
      <p><a href="/events" data-testid="error-all-events">Browse all events</a></p>
      {@render eventSearch()}
    {:else if code === 400 || code === 410 || code === 415}
      <p class="recovery-actions">
        <a class="btn" href="/events" data-testid="error-events">Browse all events</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
      {@render eventSearch()}
    {:else if code === 422}
      <p class="recovery-actions">
        <a class="btn" href="/events" data-testid="error-events">Back to events</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 403}
      <p class="recovery-actions">
        <a class="btn" href="/join" data-testid="error-join-unlock">Join to unlock member pages</a>
        <a href="/join" data-testid="error-invite">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 429 || code === 500}
      {#if adminBack}
        <p class="admin-back-note">Your submission was not saved. Reopen the form and try again.</p>
      {/if}
      <p class="recovery-actions">
        {#if adminBack}
          <a href={adminBack.href} data-testid="error-admin-back">{adminBack.label}</a>
        {/if}
        <a class="btn" href="/join" data-testid="error-invite">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else}
      <p class="recovery-actions">
        <a class="btn" href="/join" data-testid="error-invite">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-retry">Back to the homepage</a>
      </p>
    {/if}
    {#if supportReference}
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{supportReference}</code>
      </p>
    {/if}
  </section>
</Shell>
