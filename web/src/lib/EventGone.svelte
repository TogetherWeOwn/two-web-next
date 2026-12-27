<script lang="ts">
import JsonLd from "#lib/JsonLd.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import EventTitle from "#lib/EventTitle.svelte";
import { EXISTING_RESPONSES_TESTID, existingResponsesText } from "../../../src/islands/contracts";
import type { EventGoneModel } from "../../../src/kit-event-states";
import "./event-detail.css";

let { model }: { model: EventGoneModel } = $props();
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href={model.markdownAlternate} />
</svelte:head>

<EmberShell
  title={model.title}
  robots="noindex, nofollow"
  theme="event"
  activeNav="event"
  hideSignIn
>
  <div class="event-layout">
    <div class="event-layout-head">
      <nav class="event-back" aria-label="Event calendar">
        <a href="/events">← All events</a>
      </nav>
      <section class="event-hero event-gone" aria-label="Cancelled event">
        <p class="event-kicker">{model.game ?? "Community event"}</p>
        <p class="notice" role="status" data-testid="event-cancelled">Cancelled</p>
        <h1><EventTitle title={model.title} /></h1>
      </section>
      {#if model.scheduled}
        <div class="event-when">
          <time data-testid="event-cancelled-time" datetime={model.scheduled.datetime}><s>{model.scheduled.clock}</s></time>
          <div>
            <p>Cancelled · {model.scheduled.day}</p>
            <p class="event-when-zone">{model.scheduled.anchor}</p>
          </div>
        </div>
      {/if}
    </div>
    <div class="event-layout-rail">
      <section class="seat-card" aria-labelledby="event-cancelled-record-heading" data-testid="event-cancelled-record">
        <div class="seat-card-head">
          <h2 id="event-cancelled-record-heading">Cancelled</h2>
          <span class="event-tag">Cancelled</span>
        </div>
        <p data-testid={EXISTING_RESPONSES_TESTID}>{existingResponsesText(model.existingResponses)}</p>
        {#if model.nextDate}
          <p>Next one: <time datetime={model.nextDate.datetime}>{model.nextDate.whenText}</time></p>
        {/if}
        <p>Nothing else to do.</p>
        {#if model.nextDate}
          <a class="next-date-link" href={model.nextDate.href}>See the next date</a>
        {/if}
      </section>
      {#if model.facts.length > 0}
        <section class="event-facts" aria-label="Event facts" data-testid="kit-event-facts">
          <dl>
            {#each model.facts as fact (fact.key)}
              <div><dt>{fact.key}</dt><dd>{fact.value}</dd></div>
            {/each}
          </dl>
        </section>
      {/if}
    </div>
    <div class="event-layout-body event-recovery">
      <p><a class="btn" href={model.upcomingUrl}>See upcoming events</a></p>
      <p><a href={model.icsUrl} data-testid="event-cancelled-ics">Download calendar entry (.ics)</a></p>
      {#if model.related.length > 0}
        <section aria-labelledby="event-cancelled-alternatives-heading">
          <h2 id="event-cancelled-alternatives-heading">Other upcoming events</h2>
          <ul class="facts" role="list" aria-labelledby="event-cancelled-alternatives-heading" data-testid="event-cancelled-alternatives">
            {#each model.related as alternative (alternative.key)}
              <li class="card">
                <a class="alternative-link" href="/e/{alternative.key}" data-testid="event-cancelled-alternative">{alternative.title}</a>
                <p>
                  <time datetime={alternative.datetime}>{alternative.whenText}</time>
                  {#if alternative.location} · {alternative.location}{/if}
                </p>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  </div>
  <JsonLd testid="event-jsonld" json={model.jsonLd} />
  <JsonLd testid="site-jsonld" json={model.siteJsonLd} />
</EmberShell>

<style>
  .alternative-link { scroll-margin-block: calc(var(--focus-width) + var(--focus-offset)); }

  .next-date-link {
    display: inline-flex;
    vertical-align: middle;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 100%;
    min-height: 44px;
    padding: 0 var(--space-5);
    border: 0;
    border-radius: var(--radius-pill);
    background: transparent;
    box-shadow: inset 0 0 0 1px var(--color-border);
    color: var(--t1);
    font-family: var(--font-ui);
    font-size: var(--text-ui);
    font-weight: var(--font-weight-semibold);
    font-stretch: var(--font-width-button);
    cursor: pointer;
    text-decoration: none;
  }
  .next-date-link:focus-visible { outline: var(--focus-width) solid var(--color-focus-ring); outline-offset: var(--focus-offset); }
  @media (hover: hover) {
    .next-date-link:hover { background: var(--color-g3); }
    .next-date-link:hover { text-decoration: underline; }
  }
  .next-date-link:active { text-decoration: underline double; }
  @media (forced-colors: active) {
    .next-date-link { border: 1px solid ButtonText; }
    .next-date-link:focus-visible { outline-color: Highlight; }
  }
</style>
