<script lang="ts">
import AccentFont from "#lib/AccentFont.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import JoinNotice from "#lib/JoinNotice.svelte";
import LiveFeed from "#lib/LiveFeed.svelte";
import { canonicalUrl } from "../../../../src/seo";
import type { PageProps } from "./$types";

// A component-level <script> is Svelte's own; the island tag is emitted as markup.
let { data }: PageProps = $props();
const {
  inviteUrl,
  widgetUrl,
  widgetSnapshot,
  widgetStale,
  oneClickHref,
  returnTo,
  appUrl,
  joinResult,
  notice,
} = $derived(data);
const { HOME_JOIN_RESULT_COPY, JOIN_INTRO } = $derived(data.joinCopy);
const island = '<script src="/islands/join-widget.js" defer></' + "script>";
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/join.md" />
</svelte:head>

<AccentFont />
<EmberShell
  restoredWrite={data.restoredWrite}
  title="Join Together We Own"
  exactTitle="Join Together We Own"
  canonical={canonicalUrl(appUrl, "/join")}
  description={JOIN_INTRO}
  theme="join"
  activeNav="join"
  loginReturnTo={returnTo}
>
  {#if joinResult}
    <p class="notice" role="status" data-testid="join-result">
      {#if joinResult === "added"}
        {HOME_JOIN_RESULT_COPY.added}
      {:else}
        {HOME_JOIN_RESULT_COPY.alreadyInServer}{" "}
        <a href="/discord" data-testid="reinvite-link">{HOME_JOIN_RESULT_COPY.reinvite}</a>
      {/if}
    </p>
  {/if}
  {#if notice}
    <p class="notice" role="status" data-testid="join-start-notice">
      The Discord approval failed to start — try again below.
    </p>
  {/if}
  <div class="ember-join">
    <div class="join-identity">
      <img src="/icons/icon-192.png" alt="" />
      <div><strong>Together We Own</strong><p>An 18+ evening Discord gaming community · English</p></div>
    </div>
    <h1 id="join-heading">Play with people <em>who show up.</em></h1>
    <p class="join-lede">{JOIN_INTRO}</p>
    <aside class="join-card" aria-labelledby="join-card-heading">
      <h2 id="join-card-heading">Join with one sign-in</h2>
      <JoinNotice />
      <a class="btn join-primary" href={oneClickHref} data-testid="join-oneclick"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.6 5.3A17 17 0 0 0 15.4 4l-.5 1.1a15.7 15.7 0 0 0-5.8 0L8.6 4a17 17 0 0 0-4.2 1.3C1.7 9.3 1 13.2 1.3 17a17 17 0 0 0 5.2 2.6l1.1-1.8a11 11 0 0 1-1.7-.8l.4-.3a12.2 12.2 0 0 0 11.4 0l.4.3-1.7.8 1.1 1.8a17 17 0 0 0 5.2-2.6c.4-4.4-.7-8.3-3.1-11.7ZM8.7 14.7c-1 0-1.9-1-1.9-2.1s.8-2.1 1.9-2.1 1.9 1 1.9 2.1-.8 2.1-1.9 2.1Zm6.6 0c-1 0-1.9-1-1.9-2.1s.8-2.1 1.9-2.1 1.9 1 1.9 2.1-.8 2.1-1.9 2.1Z"/></svg>Join with Discord</a>
      <p>Already in our server? The same button signs you in.</p>
      <a href={inviteUrl} data-testid="join-invite">Join with an invite link instead</a>
      <div class="join-privacy">
        <p><strong>We never post as you</strong> or read your messages.</p>
        <p><strong>Leave any time.</strong> Ask a moderator and we delete your data. <a href="/privacy">How deletion works</a></p>
      </div>
      <div class="join-preview">
        {#if widgetSnapshot}
          <section aria-labelledby="discord-presence-heading" data-testid="join-widget-presence" data-live="join-presence">
            <h2 id="discord-presence-heading">
              In {widgetSnapshot.name} {widgetStale ? "as of the last update" : "now"}
            </h2>
            <p data-testid="join-widget-online">
              <strong>{widgetSnapshot.presenceCount}</strong>{" "}
              {widgetSnapshot.presenceCount === 1 ? "member online" : "members online"}
            </p>
            {#if widgetSnapshot.channels.length > 0}
              <h3>Voice and stage channels</h3>
              <ul data-testid="join-widget-channels">
                {#each widgetSnapshot.channels as channel (channel.id)}<li>{channel.name}</li>{/each}
              </ul>
            {:else}
              <p>
                No voice channels open {widgetStale ? "as of the last update." : "right now."}
              </p>
            {/if}
            <p>
              <a href={widgetSnapshot.inviteUrl ?? inviteUrl} data-testid="join-widget-invite">
                Join with an invite link
              </a>
            </p>
          </section>
        {/if}
        {#if widgetUrl}
          <div class="strap">
            <p>Discord's live server preview loads only when you ask for it.</p>
            <a
              class="btn secondary"
              href={widgetUrl}
              referrerpolicy="no-referrer"
              data-join-widget
              data-testid="join-widget-load"
            >
              Show live server preview
            </a>
            {@html island}
          </div>
        {:else if !widgetSnapshot}
          <p class="strap" data-testid="join-widget-fallback">
            Live server preview is unavailable — the join button above still works.
          </p>
        {/if}
      </div>
    </aside>
    <section class="join-steps" aria-labelledby="join-steps-heading">
      <h2 class="join-visually-hidden" id="join-steps-heading">What happens when you join</h2>
      <ol role="list">
        <li><span aria-hidden="true">01</span><div><h3>Discord asks you to say yes</h3><p>We ask for your name, your avatar and permission to add you to our server. Nothing else.</p></div></li>
        <li><span aria-hidden="true">02</span><div><h3>The bot lets you in</h3><p>It takes a few seconds. Then finish Discord's rules screening and you can post.</p></div></li>
        <li><span aria-hidden="true">03</span><div><h3>You land back here, signed in</h3><p>Pick an event and say you're in.</p></div></li>
      </ol>
    </section>
    <section class="join-norms" aria-labelledby="join-norms-heading">
      <h2 id="join-norms-heading">What we ask of you</h2>
      <ul role="list">
        <li>Be kind on voice. Newcomers get patience, not tests.</li>
        <li>If you said you're in, come, or drop out before it starts.</li>
        <li>You must be 18 or older. <a href="/rules">Read the full rules</a></li>
      </ul>
    </section>
  </div>
</EmberShell>
<LiveFeed live={data.live} />

<style>
  .ember-join {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, min(380px, 42%));
    grid-template-rows: repeat(4, auto) 1fr;
    column-gap: 36px;
    align-items: start;
  }
  .ember-join > :not(.join-card) { grid-column: 1; min-width: 0; }
  .ember-join :global(strong) { color: var(--two-color-text-primary); }
  .join-identity { display: flex; align-items: center; gap: 12px; }
  .join-identity img { width: 42px; height: 42px; border-radius: 8px; }
  .join-identity strong { font-size: var(--two-font-size-ui); }
  .join-identity p { margin: 0; color: var(--two-color-text-tertiary); font: var(--two-font-size-label) / 1.55 var(--two-font-data); }
  .ember-join h1 { margin: 20px 0 14px; font-size: clamp(36px, 4.8vw, 62px); letter-spacing: -0.04em; line-height: 0.99; }
  .ember-join h1 em { color: var(--two-color-ember); font-family: var(--two-font-accent); font-weight: var(--two-font-weight-regular); }
  .join-lede { max-width: 52ch; margin: 0; color: var(--two-color-text-secondary); font-size: 18px; }
  .join-steps { margin-top: 28px; padding: 0; border: 0; }
  .join-norms { margin-top: 12px; padding: 0; border: 0; }
  .join-steps ol, .join-norms ul { margin: 0; padding: 0; list-style: none; }
  .join-steps li { display: flex; gap: 16px; margin-bottom: 18px; }
  .join-steps li > span { color: var(--two-color-ember); font: 13px / 1.9 var(--two-font-data); }
  .join-steps h3 { margin: 0 0 3px; font-size: 17px; }
  .join-steps p { margin: 0; color: var(--two-color-text-secondary); font-size: var(--two-font-size-ui); }
  .ember-join :is(.join-norms, .join-card) > h2 { margin: 0 0 14px; font-size: 20px; }
  .join-norms li { margin-bottom: 8px; color: var(--two-color-text-secondary); }
  .join-norms li::before { content: "✓"; margin-right: 10px; color: var(--two-color-state-ok); font-weight: 700; }
  .join-card { grid-column: 2; grid-row: 1 / -1; padding: 24px; border: 1px solid var(--ember-hair-2); border-radius: var(--two-radius-l); background: var(--ember-card); box-shadow: var(--ember-card-shadow); color: var(--two-color-text-secondary); font-size: var(--two-font-size-small); }
  .join-card p { margin: 10px 0; }
  .join-primary { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; }
  .join-primary svg { width: 1em; height: 1em; flex: none; }
  .join-privacy, .join-preview { margin-top: 18px; padding-top: 8px; border-top: 1px solid var(--ember-hair-1); }
  .join-preview section { padding: 0; border: 0; }
  .join-preview h2 { display: flex; align-items: center; gap: 8px; margin: 10px 0; color: var(--two-color-text-tertiary); font: var(--two-font-size-label) / 1.55 var(--two-font-data); letter-spacing: var(--two-tracking-label); text-transform: uppercase; }
  .join-preview h2::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--two-color-state-ok); box-shadow: 0 0 10px var(--two-color-state-ok); }
  .join-preview h3 { margin: 0 0 8px; font-size: var(--two-font-size-small); }
  .join-preview ul { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .join-preview li { padding: 5px 12px; border: 1px solid var(--ember-hair-2); border-radius: var(--two-radius-pill); color: var(--two-color-text-primary); font: var(--two-font-size-label) / 1.55 var(--two-font-data); }
  .join-preview :global(.strap) { display: block; width: auto; margin: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; letter-spacing: normal; text-transform: none; }
  .join-preview :global(.strap[hidden]) { display: none; }
  .join-preview :global(iframe) { display: block; max-width: 100%; margin-top: 10px; border: 0; }
  .join-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  @media (max-width: 820px) {
    .ember-join { display: block; }
    .join-card { margin-top: 24px; }
  }
</style>
