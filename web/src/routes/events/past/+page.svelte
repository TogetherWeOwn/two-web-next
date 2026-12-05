<script lang="ts">
import EventCard from "#lib/EventCard.svelte";
import Shell from "#lib/Shell.svelte";
import {
  EVENTS_EMPTY_COPY,
  EVENTS_SUBSCRIBE_TESTID,
  PAST_EVENTS_BACK_TESTID,
  PAST_EVENTS_COPY,
  PAST_EVENTS_EMPTY_TESTID,
  PAST_EVENTS_ISLAND,
  PAST_EVENTS_LIST_TESTID,
  PAST_EVENTS_OUT_OF_RANGE_TESTID,
  PAST_EVENTS_PAGER_NEWER_TESTID,
  PAST_EVENTS_PAGER_OLDER_TESTID,
  PAST_EVENTS_PAGER_TESTID,
  PAST_EVENTS_SEARCH_MISS_TESTID,
  PAST_EVENTS_TESTID,
  PAST_EVENTS_UNREADABLE_TESTID,
  pastEventsHasNewer,
  pastEventsOutOfRangeCopy,
  pastEventsState,
  pastEventsUnreadableCopy,
  pastEventsUrl,
} from "../../../../../src/islands/contracts";
import { feedUrl, rssUrl, webcalUrl } from "../../../../../src/events/feeds";
import { SUBSCRIPTION_GUIDANCE } from "../../../../../src/events/subscription-copy";
import { canonicalUrl } from "../../../../../src/seo";
import type { PageProps } from "./$types";

// Markup contract of PastEventsPage (src/events/pages.tsx): the island
// script, test ids and copy are shared, so the existing E2E and island apply.
let { data }: PageProps = $props();
const { rows, page, hasMore, totalPages, appUrl, q = "" } = $derived(data);
const destination = $derived(pastEventsUrl(page, q));
const state = $derived(pastEventsState(page, totalPages, rows.length, q));
const calendarFeedUrl = $derived(feedUrl(appUrl));
// A component-level <script> is Svelte's own; the island tags are emitted as markup.
const islands =
  '<script src="/islands/copy-link.js" defer></' +
  'script> <script src="/islands/past-events.js" defer></' +
  "script>";
// csr=false still emits a structural client route node. Keep the archive cards
// server-only, like the home-event list, so that unused asset does not carry them.
// Direct server compilation without Vite's env renders the cards normally.
</script>

<Shell
  restoredWrite={data.restoredWrite}
  title="Past events"
  canonical={canonicalUrl(appUrl, destination)}
  robots="noindex, follow"
  description="Look back at the community’s game nights and tournaments."
  theme="schedule"
  activeNav="events"
  mainClass="events-page"
  loginReturnTo={destination}
>
  <section data-island={PAST_EVENTS_ISLAND} data-testid={PAST_EVENTS_TESTID} data-page={page} data-total-pages={totalPages} data-query={q} data-load-error={PAST_EVENTS_COPY.failed} aria-labelledby="past-events-heading">
    <div class="schedule-heading">
      <p class="strap">The archive</p>
      <h1 id="past-events-heading" tabindex="-1">Past events</h1>
      <p>Game nights we’ve shared. Find the next one in the <a href="/events">upcoming schedule</a>.</p>
    </div>
    <p>
      <a href={webcalUrl(appUrl)} data-testid={EVENTS_SUBSCRIBE_TESTID}>{EVENTS_EMPTY_COPY.subscribe}</a>{" "}
      <a href={rssUrl(appUrl)}>RSS feed</a> <a href={calendarFeedUrl}>Download calendar (.ics)</a>
    </p>
    <!-- Static mirror of subscriptionHelp() (src/events/subscription-help.tsx):
         {@html} inside this section leaves hydration anchors with no Hono
         counterpart and breaks the cross-target section contract. -->
    <details class="subscription-help" data-testid="subscription-help">
      <summary>How to subscribe to the calendar</summary>
      <p>{SUBSCRIPTION_GUIDANCE[0]}</p>
      <p>{SUBSCRIPTION_GUIDANCE[1]}</p>
      <label for="calendar-feed-url">Calendar feed URL</label>
      <div class="subscription-copy">
        <input id="calendar-feed-url" data-testid="subscription-feed-url" type="text" value={calendarFeedUrl} readonly /><button class="btn" type="button" data-testid="subscription-copy-button" data-copy-link={calendarFeedUrl} data-copy-feed="true" hidden>Copy feed URL</button>
      </div>
      <p data-testid="subscription-manual-copy">Select the feed URL and copy it manually in your calendar app.</p>
      <p role="status" aria-atomic="true" data-copy-toast data-testid="subscription-copy-status"></p>
      <p>{SUBSCRIPTION_GUIDANCE[2]}</p>
    </details>
    <!-- Plain GET navigation outside the binder's swapped zones: submitting
        starts from page 1 with JS off, and fragment turns never swallow it.
        Same shape as the calendar search form. -->
    <form method="get" action="/events/past" role="search">
      <label class="sr-only" for="past-events-search-input">Search past events</label>
      <input id="past-events-search-input" type="search" name="q" value={q} placeholder="Search past events" />
      <button class="btn" type="submit">Search</button>
    </form>
    <div data-archive-state>
      {#if q}<p role="status">Past events matching “{q}”. <a href="/events/past">Clear search</a></p>{/if}
      {#if state === "search-miss"}
        <p role="status" data-testid={PAST_EVENTS_SEARCH_MISS_TESTID}>No past events match “{q}”. <a href="/events/past">Clear search</a></p>
      {:else if state === "empty"}
        <div data-testid={PAST_EVENTS_EMPTY_TESTID}>
          <p>{PAST_EVENTS_COPY.empty}</p>
          <p><a href="/join">{PAST_EVENTS_COPY.join}</a></p>
        </div>
      {:else if state === "out-of-range"}
        <p role="status" data-testid={PAST_EVENTS_OUT_OF_RANGE_TESTID}>{pastEventsOutOfRangeCopy(page, totalPages)}{" "}<a href={pastEventsUrl(1, q)}>Back to page 1</a></p>
      {:else if state === "unreadable"}
        <p role="status" data-testid={PAST_EVENTS_UNREADABLE_TESTID}>{pastEventsUnreadableCopy(page, totalPages, hasMore)}</p>
      {/if}
    </div>
    <ul data-testid={PAST_EVENTS_LIST_TESTID} data-archive-list hidden={rows.length === 0}>{#if import.meta.env?.SSR !== false}{#each rows as e (e.eventKey)}<EventCard {e} {q} archive={{ page, q }} />{/each}{/if}</ul>
    <nav aria-label="Past event pages" data-archive-pager data-testid={PAST_EVENTS_PAGER_TESTID}>{#if pastEventsHasNewer(page, totalPages)}<a data-testid={PAST_EVENTS_PAGER_NEWER_TESTID} data-archive-page href={pastEventsUrl(Math.min(page - 1, totalPages), q)}>Newer</a>{/if}{" "}{#if totalPages > 0}<span>{`Page ${page} of ${totalPages}`}</span>{/if}{" "}{#if hasMore}<a data-testid={PAST_EVENTS_PAGER_OLDER_TESTID} data-archive-page href={pastEventsUrl(page + 1, q)}>Older</a>{/if}</nav>
    <p><a data-testid={PAST_EVENTS_BACK_TESTID} href="/events">Back to upcoming events</a></p>
    <p role="status" data-archive-feedback></p>
  </section>
  {@html islands}
</Shell>

<!-- The archive cards are server-only; include their presentation in the
     route stylesheet so it is available to the browser. -->
<style>
  /* Match the archive markup even when the island replaces the pager links. */
  :global {
    .base-theme [data-testid="past-events"] {
      .subscription-help {
        background: var(--g2);
        border: 1px solid var(--border);
        border-radius: var(--radius-m);
        padding: var(--space-2) var(--space-4);
      }

      .subscription-help summary {
        color: var(--t1);
        font-weight: var(--font-weight-semibold);
        min-block-size: 44px;
        padding-block: var(--space-inset-tight);
        cursor: pointer;
      }

      .subscription-help summary::marker {
        color: var(--ember);
      }

      .subscription-help[open] summary {
        color: var(--ember);
        border-block-end: 1px solid var(--color-hair2);
      }

      .subscription-help summary:hover {
        color: var(--accent-hi);
      }

      .subscription-help label {
        color: var(--t1);
        font-weight: var(--font-weight-medium);
      }

      .subscription-help p {
        color: var(--t2);
        margin-block: var(--space-3);
      }

      .subscription-copy {
        gap: var(--space-3);
        margin-block-start: var(--space-2);
      }

      .subscription-copy input {
        background: var(--g0);
        color: var(--t1);
        border-color: var(--t3);
        border-radius: var(--radius-s);
        min-block-size: 44px;
        font: var(--text-small) / var(--leading-body) var(--font-data);
        padding-inline: var(--space-3);
      }

      .subscription-copy button {
        border-radius: var(--radius-s);
      }

      [data-copy-toast]:empty {
        margin: 0;
      }

      [data-copy-toast]:not(:empty) {
        background: var(--g3);
        color: var(--t1);
        border: 1px solid var(--border);
        border-radius: var(--radius-s);
        padding: var(--space-2) var(--space-3);
      }

      [data-archive-pager] {
        align-items: center;
        gap: var(--space-3);
        color: var(--t2);
      }

      [data-archive-page] {
        background: var(--g2);
        color: var(--ember);
        border: 1px solid var(--t3);
        border-radius: var(--radius-s);
        padding-inline: var(--space-4);
      }

      [data-archive-page]:hover {
        background: var(--g3);
        color: var(--accent-hi);
      }
    }
  }

  :global([data-testid="past-events"] .event-title) {
    display: flex;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  :global([data-testid="past-events"] .event-state) {
    font-family: var(--font-data);
    font-size: var(--text-label);
    line-height: var(--leading-label);
    letter-spacing: var(--tracking-label);
    text-transform: uppercase;
    padding: var(--space-inset-tag-y) var(--space-inset-tag-x);
    border: 1px solid var(--color-hair2);
    border-radius: var(--radius-s);
    color: var(--t2);
    white-space: nowrap;
  }

  :global([data-testid="past-events"] .state-glyph) {
    width: 16px;
    height: 16px;
    flex: none;
    margin-block-start: calc((1lh - 16px) / 2);
    color: var(--t3);
  }

  @media (max-width: 820px) {
    :global([data-testid="past-events"] .state-glyph) { display: none; }
  }
</style>
