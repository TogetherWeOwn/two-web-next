<script lang="ts">
import "./home.css";
import AccentFont from "#lib/AccentFont.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import LiveFeed from "#lib/LiveFeed.svelte";
import LiveSentence from "#lib/LiveSentence.svelte";
import VoicePanel from "#lib/VoicePanel.svelte";
import { seatAvailability } from "../../../src/events/pages-calendar-row";
import type { HomeUpcomingRow } from "../../../src/events/reads";
import { groupTeaserEvents } from "../../../src/events/teaser-groups";
import { featuredImageSrc } from "../../../src/featured-image";
import type { HomeNotice } from "../../../src/home-copy";
import {
  SPOTS_LEFT_TESTID,
  cardTimeLabel,
  goingCountText,
  isValidZone,
} from "../../../src/islands/contracts";
import { canonicalUrl } from "../../../src/seo";
import { siteJsonLd } from "../../../src/seo-json-ld";
import type { PageProps } from "./$types";
import HomeGuestIntro from "./HomeGuestIntro.svelte";

let { data }: PageProps = $props();
const {
  session,
  sessionUnavailable,
  notice,
  joinResult,
  inviteUrl,
  appUrl,
  counts,
  countsSnapshot,
  upcomingEvents,
  eventsUnavailable,
  featured,
  imageHosts,
  voice,
} = $derived(data);
const { HOME_NOTICES, HOME_JOIN_RESULT_COPY, FALLBACK_RANKS, JOIN_INTRO } = $derived(data.homeCopy);
const canonical = $derived(canonicalUrl(appUrl, "/"));
const noticeText = $derived(notice ? HOME_NOTICES[notice as HomeNotice] : null);
const ranks = $derived(counts.ranks.length ? counts.ranks : FALLBACK_RANKS);
const siteGraph = $derived(siteJsonLd(appUrl));
const renderTime = $derived(new Date(data.nowMs));
const groupedEvents = $derived(groupTeaserEvents<HomeUpcomingRow>(upcomingEvents, renderTime));
const weekEvents = $derived(
  upcomingEvents.filter(
    (event: HomeUpcomingRow) =>
      event.startsAt >= renderTime &&
      groupedEvents.some((group) => group.key !== "later" && group.events.includes(event)),
  ),
);
const showMemberDetails = $derived(session?.member && !sessionUnavailable);
function ownRsvp(event: HomeUpcomingRow) {
  if (!showMemberDetails || event.source !== "canonical") return null;
  const status = data.memberRsvps?.find((rsvp) => rsvp.eventKey === event.eventKey)?.status;
  return status === "going" || status === "waitlisted" ? status : null;
}
const nextOwnEvent = $derived(
  session?.member
    ? (upcomingEvents as HomeUpcomingRow[])
        .flatMap((event) => {
          if (event.source !== "canonical" || event.startsAt <= renderTime) return [];
          const answer = data.memberRsvps?.find((rsvp) => rsvp.eventKey === event.eventKey);
          if (answer?.status !== "going" && answer?.status !== "waitlisted") return [];
          return [{ event, status: answer.status as "going" | "waitlisted" }];
        })
        .sort((a, b) => a.event.startsAt.getTime() - b.event.startsAt.getTime())[0]
    : undefined,
);
const rsvpLabel = { going: "Going", waitlisted: "Waitlisted" };
function eventHref(event: HomeUpcomingRow) {
  if (event.source === "canonical") return `/e/${encodeURIComponent(event.eventKey)}`;
  return session?.member ? inviteUrl : "/join";
}
const heroRsvp = $derived(!sessionUnavailable && !eventsUnavailable ? nextOwnEvent : undefined);
const nextPublicEvent = $derived(
  upcomingEvents.find((event: HomeUpcomingRow) => event.startsAt > renderTime),
);
const heroEvent = $derived(eventsUnavailable ? undefined : (heroRsvp?.event ?? nextPublicEvent));
const voiceAudience = $derived(session?.member ? "member" : "guest");
const homeVoice = $derived(
  !sessionUnavailable &&
    voice?.snapshot &&
    voice.audience === voiceAudience &&
    // Too few people in voice to say how many, so the next event leads.
    !(voice.audience === "guest" && voice.snapshot.count === null)
    ? voice
    : undefined,
);
const nextVoiceEvent = $derived.by(() => {
  if (eventsUnavailable) return undefined;
  if (!nextPublicEvent) return null;
  const { title, startsAt, timezone } = nextPublicEvent;
  return {
    title,
    timeLabel: `${cardTimeLabel(startsAt, timezone)} (${isValidZone(timezone) ? timezone : "UTC"})`,
  };
});
</script>

{#snippet teaserTime(event: HomeUpcomingRow)}
  <time datetime={event.startsAt.toISOString()}>{cardTimeLabel(event.startsAt, event.timezone)} ({isValidZone(event.timezone) ? event.timezone : "UTC"})</time>
{/snippet}

{#snippet rsvpTag(status: "going" | "waitlisted")}
  <span class="ember-tag" data-status={status}>{rsvpLabel[status]}</span>
{/snippet}

{#snippet schedulePanel()}
  <aside class="ember-home-panel" aria-labelledby="home-panel-heading">
    <div class="panel-top">
      <h2 id="home-panel-heading">{heroRsvp ? "Your RSVP" : "On the schedule"}</h2>
      {#if heroRsvp}{@render rsvpTag(heroRsvp.status)}{:else if heroEvent}<span class="ember-tag">Next up</span>{/if}
    </div>
    {#if heroEvent}
      <p><strong>{heroEvent.title}</strong></p>
      {@render teaserTime(heroEvent)}
      <a href={eventHref(heroEvent)}>{heroEvent.source === "discord" ? "Open Discord" : "View event details"}</a>
    {:else}
      <p><strong>{eventsUnavailable ? "Schedule unavailable" : "No upcoming game nights"}</strong></p>
      <a href={session?.member ? "/discord" : "/join"}>Find us on Discord</a>
    {/if}
  </aside>
{/snippet}

{#snippet homeContent()}
  {#if joinResult}
    <p class="notice" role="status" data-testid="join-result">
      {#if joinResult === "added"}
        {HOME_JOIN_RESULT_COPY.added}
      {:else}
        {HOME_JOIN_RESULT_COPY.alreadyInServer}
        {" "}<a href="/discord" data-testid="reinvite-link">{HOME_JOIN_RESULT_COPY.reinvite}</a>
      {/if}
    </p>
  {:else if noticeText}
    <p class="notice" role="status" data-testid="notice">{noticeText}</p>
    {#if notice === "signin_failed" || notice === "signin_denied" || notice === "signin_unavailable" || notice === "signout_incomplete"}
      <p>
        <a href="/auth/discord" data-testid="notice-retry">Try signing in again</a>
      </p>
    {/if}
  {/if}
  <section class="hero kit-home" aria-labelledby="home-heading" data-live="home-hero">
    <div>
      <!-- A member's live headline brings its own pill. -->
      {#if homeVoice?.audience !== "member"}<p class="strap">A close-knit gaming clan / mostly evenings / 18+</p>{/if}
      {#if homeVoice}
        <LiveSentence view={homeVoice} nextEvent={nextVoiceEvent} headingId="home-heading" showActions={false} />
      {:else}
        <h1 id="home-heading">
          {#if !eventsUnavailable && nextPublicEvent}
            Next game night: <em>{nextPublicEvent.title}</em>. <span>Come play with us.</span>
          {:else}
            The lobby is <em>open</em>.
          {/if}
        </h1>
      {/if}
      <div class="hero-action">
        {#if sessionUnavailable}
          <a class="btn" href="/join" data-testid="discord-join">Join with an invite link</a>
          <p class="lead">Sign-in is unavailable right now. The invite still works.</p>
        {:else if session?.member}
          <a id="discord-heading" class="btn" href={inviteUrl}>Open Discord</a>
          <p class="lead">Catch up with the clan in Discord.</p>
        {:else}
          <a class="btn" href="/join" data-testid="join">Join with Discord</a>
          <p class="lead">{session ? "You're signed in. Join the server to play with us." : "We spent most of our life private. Now you can just turn up."}</p>
        {/if}
      </div>
      {#if !session && !sessionUnavailable && eventsUnavailable}
        <p><a href="/join" data-testid="discord-join">Join with an invite link instead</a></p>
      {/if}
      {#if notice === "join_failed"}
        <p><a href="/join">Join with an invite link instead</a></p>
      {/if}
      {#if countsSnapshot}
        <p class="counts" data-testid="member-count" data-stale={countsSnapshot.stale}>
          <strong>{countsSnapshot.memberCount}</strong> members{#if countsSnapshot.onlineCount != null}
            {" · "}<strong>{countsSnapshot.onlineCount}</strong> online{/if}
          {#if countsSnapshot.stale}
            {" · Last seen "}<time datetime={countsSnapshot.observedAt}>{cardTimeLabel(new Date(countsSnapshot.observedAt), "UTC")} UTC</time>
          {/if}
        </p>
      {/if}
      {#if voice && !voice.snapshot}
        <p class="counts" data-testid="voice-down">Voice numbers are not available right now.</p>
      {/if}
    </div>
    {#if homeVoice}
      <div class="home-voice-panels">
        <VoicePanel view={homeVoice} />
        {@render schedulePanel()}
      </div>
    {:else}
      {@render schedulePanel()}
    {/if}
  </section>
  {@render homeBelowHero()}
{/snippet}

{#snippet homeFeatured()}
  {#if featured.length > 0}
    <section aria-labelledby="featured-heading" data-testid="featured-content">
      <div class="band-head"><h2 id="featured-heading">From the community team</h2></div>
      <div class="facts">
        {#each featured as item (item.id)}
          {@const src = item.imageUrl ? featuredImageSrc(item.imageUrl, appUrl, imageHosts) : null}
          <article class="card" data-testid="featured-item">
            <h3>{#if item.url}<a href={item.url}>{item.title}</a>{:else}{item.title}{/if}</h3>
            {#if item.body}<p>{item.body}</p>{/if}
            {#if src}
              <img
                class="featured-image"
                {src}
                alt={item.imageAlt?.trim() || item.title}
                width="640"
                height="360"
                loading="lazy"
                decoding="async"
                referrerpolicy="no-referrer"
              />
            {/if}
          </article>
        {/each}
      </div>
    </section>
  {/if}
{/snippet}

{#snippet homeLadder()}
  <section aria-label="Community ladder" class="community-ladder" data-live="home-ladder">
    <div class="band-head">
      <h2>Prospect → Member</h2>
      <p>Staff can make you a Member, no game required.</p>
    </div>
    <dl class="rank-stack" data-testid="rank-stack">
      {#each ranks as rank (rank.key)}
        <div class="card" data-rank={rank.key}>
          <dt>{rank.label}</dt>
          <dd>{rank.memberCount}</dd>
        </div>
      {/each}
    </dl>
  </section>
{/snippet}

{#snippet homeBelowHero()}
  {#if !session?.member}<HomeGuestIntro />{/if}
  <section class="week-band" aria-labelledby="home-week-heading" data-live="home-week">
    <div class="band-head">
      <h2 id="home-week-heading">{showMemberDetails ? "Your week," : "This week,"} <span>when we play.</span></h2>
      <p>
        Times are shown in each event’s time zone.
        {#if showMemberDetails}Your RSVPs are marked in the agenda.{/if}
      </p>
    </div>
    <div class="week-panel">
      {#if eventsUnavailable}
        <p>We couldn’t load this week’s schedule.</p>
      {:else if weekEvents.length > 0}
        <ul class="week-agenda" role="list">
          {#each weekEvents as event (event.source === "discord" ? `discord-${event.discordId}` : `canonical-${event.eventKey}`)}
            {@const status = ownRsvp(event)}
            <li>
              {@render teaserTime(event)}
              <strong>{event.title}</strong>
              {#if status}{@render rsvpTag(status)}
              {:else}<a href={eventHref(event)} aria-label={`${event.source === "discord" ? "Open Discord" : "Details"}: ${event.title}`}>{event.source === "discord" ? "Open Discord" : "Details"}</a>{/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p>No new starts in this preview. <a href="/events">See all events</a></p>
      {/if}
    </div>
  </section>
  <section class="event-band" aria-labelledby="home-events-heading" data-live="home-events">
    <div class="band-head">
      <h2 id="home-events-heading">What’s on. <span>{showMemberDetails ? "Plan your next game." : "Come along."}</span></h2>
      <p>Browse upcoming game nights. Open an event for the details or head to Discord for events hosted there.</p>
    </div>
    {#if !eventsUnavailable && upcomingEvents.length > 0}
      <ul class="facts home-events" role="list" data-testid="home-events-list">
        {#if import.meta.env?.SSR !== false}
          {#each groupedEvents as group (group.key)}
            <li class="home-events-group" data-testid={"home-events-group-" + group.key}>
              <h3>{group.label}</h3>
              <ul class="schedule-rows" role="list">
                {#each group.events as event (event.source === "discord" ? `discord-${event.discordId}` : `canonical-${event.eventKey}`)}
                  {@const status = ownRsvp(event)}
                  <li class="card" data-source={event.source}>
                    <a
                      class="home-event-link"
                      href={eventHref(event)}
                      data-testid={event.source === "discord" ? "home-event-discord" : undefined}
                    >
                      {@render teaserTime(event)}
                      <div class="event-meta">
                        <h4>{event.title}</h4>
                        {#if event.source === "canonical" && event.game?.trim()}<p>{event.game.trim()}</p>{/if}
                        {#if showMemberDetails && event.source === "canonical" && event.organizer_name?.trim()}
                          <p class="home-event-host" data-testid="event-card-host">Hosted by {event.organizer_name.trim()}</p>
                        {/if}
                        {#if event.location}<p>{event.location}</p>{/if}
                        {#if status}
                          <div data-testid="home-event-own-rsvp">{@render rsvpTag(status)}</div>
                        {/if}
                      </div>
                      {#if event.source === "discord"}
                        <p>RSVP in Discord · <span data-testid="event-schedule-availability">Discord-managed</span></p>
                      {:else}
                        {@const availability = event.endsAt && event.endsAt.getTime() <= renderTime.getTime()
                          ? { state: "past", text: "Ended" }
                          : seatAvailability(event)}
                        <p>
                          {goingCountText(event.goingCount, event.capacity)}{" · "}
                          <span data-testid={availability.state === "full" ? SPOTS_LEFT_TESTID : "event-schedule-availability"}>{availability.text}</span>
                        </p>
                      {/if}
                      <span class="schedule-action">{event.source === "discord" ? "Open Discord" : "Details"}</span>
                    </a>
                  </li>
                {/each}
              </ul>
            </li>
          {/each}
        {/if}
      </ul>
      <p>
        <a href="/events">See all events <span aria-hidden="true">→</span></a>
      </p>
    {:else}
      <div
        class="card"
        data-testid="home-events-empty"
        data-state={eventsUnavailable ? "unavailable" : "empty"}
      >
        <h3>
          {#if eventsUnavailable}
            Game nights are unavailable right now.
          {:else}
            Nothing scheduled yet.
          {/if}
        </h3>
        <p>
          {#if eventsUnavailable}
            We couldn’t load the schedule.
            <a href={session?.member ? "/discord" : "/join"} data-testid="home-events-empty-link">The Discord</a>
            is still open — check there for the next game night.
          {:else}
            Game nights get posted here.
            <a href="/join" data-testid="home-events-empty-link">Join the Discord</a>
            and you’ll hear about the next one.
          {/if}
        </p>
        {#if !eventsUnavailable}
          <p><a href={session?.member ? "/discord" : "/join"} data-testid="home-suggest-event">Suggest an event in Discord</a></p>
        {/if}
      </div>
    {/if}
    {#if !session && (eventsUnavailable || upcomingEvents.length > 0)}
      <p>
        <a href="/join" data-testid="home-events-join">
          Join the Discord <span aria-hidden="true">→</span>
        </a>
      </p>
    {/if}
  </section>
  {@render homeFeatured()}
  {#if showMemberDetails}
    <section id="community-heading" class="standing-band" aria-labelledby="home-standing-heading" data-testid="home-standing">
      <div class="band-head">
        <h2 id="home-standing-heading">Where you stand.</h2>
        <p>Your next RSVP and your place on the leaderboard.</p>
      </div>
      <dl class="standing-card">
        <div>
          <dt>Next RSVP</dt>
          <dd>
            {#if eventsUnavailable}
              <p>We couldn’t load your next RSVP.</p>
              <a href="/discord">Check Discord for game nights</a>
            {:else if heroRsvp}
              <a href={eventHref(heroRsvp.event)}>{heroRsvp.event.title}</a>
              <p>{@render teaserTime(heroRsvp.event)}</p>
              <p>{@render rsvpTag(heroRsvp.status)}</p>
            {:else}
              <p>No upcoming RSVP in this preview.</p>
              <a href="/events">Browse all events</a>
            {/if}
          </dd>
        </div>
        <div>
          <dt>Leaderboard</dt>
          <dd><a href="/leaderboards/members?scope=relative">See where you place</a></dd>
        </div>
      </dl>
    </section>
  {/if}
  {#if !session?.member}
    {@render homeLadder()}
    <section class="join-band" aria-labelledby="join-band-heading" data-testid="join-band">
      <div>
        <h2 id="join-band-heading">Pull up a <em>chair.</em></h2>
        {#if sessionUnavailable}
          <p>Sign-in isn't answering right now. The invite link still gets you into the server.</p>
        {:else if notice === "join_failed"}
          <p>The bot couldn't add you just now. The invite link still gets you in.</p>
        {:else}
          <p>{JOIN_INTRO}</p>
        {/if}
      </div>
      {#if sessionUnavailable || notice === "join_failed"}
        <a class="join-band-btn" href="/join" data-testid="join-band-invite">Join with an invite link</a>
      {:else}
        <a class="join-band-btn" href="/join" data-testid="join-band-join">Join with Discord</a>
      {/if}
    </section>
  {/if}
  <JsonLd testid="site-jsonld" json={siteGraph} />
{/snippet}
<AccentFont />
<EmberShell
  restoredWrite={data.restoredWrite}
  title="The lobby is open"
  exactTitle="Together We Own — the lobby is open"
  {canonical}
  description="We spent most of our life private. Now you can just turn up."
  theme="home"
  homeFont
  activeNav="home"
  mainClass="ember-home-main"
>
  {@render homeContent()}
</EmberShell>
<LiveFeed live={data.live} />

<style>
  @font-face {
    font-family: "Ember Home Sans";
    src: url("/fonts/ember-home-sans-v1.woff2") format("woff2");
    font-weight: 400 900;
    font-display: swap;
    unicode-range: U+0020-007E, U+00A0, U+00A9, U+00B7, U+2013-2014, U+2018-2019;
  }
</style>
