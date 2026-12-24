<script lang="ts">
import type { Snippet } from "svelte";
import { dealsLink } from "#lib/catalog-nav.ts";
import JoinNotice from "#lib/JoinNotice.svelte";
import JoinNoticeBar from "#lib/JoinNoticeBar.svelte";

const signInUrl = (returnTo: string | null) =>
  returnTo ? `/auth/discord?next=${encodeURIComponent(returnTo)}` : "/auth/discord";

let {
  activeNav,
  member = false,
  loginReturnTo = null,
  accountChrome,
  authenticated = false,
  hideAccount = false,
  joinNotice = !hideAccount && !authenticated && !(member && accountChrome),
  menuFallbackOnly = false,
  ember = false,
}: {
  activeNav?: "home" | "events" | "event" | "leaderboard" | "deals";
  member?: boolean;
  loginReturnTo?: string | null;
  accountChrome?: Snippet;
  /** Drop the account area entirely, as Hono account={false} does on sessionless pages. */
  hideAccount?: boolean;
  /** Show the join notice before the account links. Turn off when they offer no way to join or sign in. */
  joinNotice?: boolean;
  /** Server-established session presentation, separate from membership and chrome. */
  authenticated?: boolean;
  menuFallbackOnly?: boolean;
  ember?: boolean;
} = $props();
const menuIsland = '<script src="/islands/site-header-menu.js" defer></' + "script>";
const dealsLinked = dealsLink();
const offerJoin = $derived(ember && !hideAccount && !authenticated && !accountChrome);
</script>

{#snippet joinLink(extraClass = "")}
  <a class={["ember-header-action", "ember-header-join", extraClass]} href="/join">Join</a>
{/snippet}

{#snippet menuContent()}
  <nav class="main-nav" aria-label="Primary">
    <a class:ember-menu-home={ember} href="/" aria-current={activeNav === "home" ? "page" : undefined}>Home</a>
    <a
      href="/events"
      aria-current={activeNav === "events" ? "page" : activeNav === "event" ? "location" : undefined}
      >Events</a
    >
    {#if member || activeNav === "leaderboard"}<a
        href="/leaderboards/members"
        aria-current={activeNav === "leaderboard" ? "page" : undefined}>{ember ? "Ladder" : "Leaderboard"}</a
      >{/if}
    {#if dealsLinked()}<a href="/deals" aria-current={activeNav === "deals" ? "page" : undefined}>Game deals</a>{/if}
    {#if ember}<a href="/about">About</a>{/if}
  </nav>
  {#if !ember}
    <a class="brand" href="/" aria-label="Together We Own homepage">
      <img src="/logo.svg" width="180" height="50" alt="Together We Own" />
    </a>
  {/if}
  {#if !hideAccount}
    {#if joinNotice}<JoinNotice />{/if}
    <nav class="header-account" class:menu-signed-in={authenticated} aria-label="Account">
      {#if accountChrome}
        {@render accountChrome()}
      {:else if ember && !authenticated}
        <a class="ember-header-action" href={signInUrl(loginReturnTo)} aria-label="Sign in with Discord" data-testid="signin">Sign in</a>
      {:else if !ember}
        <div class:menu-desktop-account={authenticated}>
          <span class="account-caption">Welcome, guest</span>
          <a class="btn" href={signInUrl(loginReturnTo)} data-testid="signin">Sign in with Discord</a>
        </div>
      {/if}
      {#if offerJoin}{@render joinLink()}{/if}
      {#if authenticated}
        <form class="menu-account-actions" method="post" action="/logout">
          {#if member || activeNav === "leaderboard"}<a href="/profile">Profile</a>{/if}
          <button type="submit" data-testid="menu-signout">Sign out</button>
        </form>
      {/if}
    </nav>
  {/if}
{/snippet}
<a class="skip-link" href="#main">Skip to content</a>
{#if joinNotice}<JoinNoticeBar wideOnly={!offerJoin} />{/if}
<header class="bar site-header" class:ember-header={ember} id="menu-sheet" data-kit-site-header>
  <a class="brand menu-brand" href="/" aria-label="Together We Own homepage" aria-current={ember && activeNav === "home" ? "page" : undefined}>
    <img src="/logo.svg" width="180" height="50" alt={ember ? "" : "Together We Own"} />
  </a>
  {#if offerJoin}{@render joinLink("ember-compact-join")}{/if}
  <a class="menu-toggle" id="kit-menu" href="#menu-sheet" aria-label="Menu" aria-controls="kit-menu-panel">
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
  </a>
  <div class="menu-sheet" id="kit-menu-panel">
    {@render menuContent()}
    <a class="menu-close" href="#kit-menu">Close menu</a>
  </div>
</header>
{#if !menuFallbackOnly}{@html menuIsland}{/if}
