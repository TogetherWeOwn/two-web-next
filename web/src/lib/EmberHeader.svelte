<script module lang="ts">
export type ActiveNav =
  | "home"
  | "events"
  | "event"
  | "leaderboard"
  | "members"
  | "hotzones"
  | "deals"
  | "about"
  | "join";
</script>

<script lang="ts">
import { on } from "svelte/events";
import { loginUrl } from "../../../src/islands/contracts";
import { useSite } from "#lib/site-context.ts";

let {
  activeNav,
  hideSignIn = false,
  hideName = false,
  hideJoin = false,
  loginReturnTo = null,
}: {
  activeNav?: ActiveNav;
  hideSignIn?: boolean;
  hideName?: boolean;
  /** For pages only a signed-in person reaches. They can render while the viewer is unknown. */
  hideJoin?: boolean;
  loginReturnTo?: string | null;
} = $props();

const site = useSite();
const viewer = $derived(site().viewer);
const offerJoin = $derived(!hideJoin && !viewer?.member);

// A client-side visit to the same route keeps this component, and an open menu, mounted.
const closeOnFollow = (menu: HTMLElement) =>
  on(menu, "click", (event) => {
    if ((event.target as Element).closest("a")) menu.hidePopover?.();
  });
</script>

{#snippet item(href: string, label: string, key: ActiveNav)}
  <a {href} aria-current={activeNav === key ? "page" : undefined}>{label}</a>
{/snippet}

<header class="ember-top" data-kit-site-header>
  <div class="ember-top-row">
    <a class="ember-logo" href="/" aria-label="Together We Own homepage" aria-current={activeNav === "home" ? "page" : undefined}>
      <img src="/logo.svg" width="130" height="36" alt="" />
    </a>
    <div class="ember-menu" id="site-menu" popover {@attach closeOnFollow}>
      <nav class="ember-nav" aria-label="Primary">
        <a href="/events" aria-current={activeNav === "events" ? "page" : activeNav === "event" ? "location" : undefined}>Events</a>
        {#if viewer?.member}
          {@render item("/leaderboards/members", "Ladder", "leaderboard")}
          {@render item("/members", "Members", "members")}
          {@render item("/hotzones", "Hot zones", "hotzones")}
        {/if}
        {#if site().dealsLinked}{@render item("/deals", "Game deals", "deals")}{/if}
        {@render item("/about", "About", "about")}
        {#if offerJoin}{@render item("/join", "Join", "join")}{/if}
        {#if viewer?.moderator && !hideName}<a href="/admin">Admin</a>{/if}
      </nav>
      {#if viewer || !hideSignIn}
        <nav class="ember-account" aria-label="Account">
          {#if viewer}
            {#if viewer.member}
              <a class="ember-who" href="/profile">{hideName ? "Your profile" : viewer.username}</a>
            {:else}
              <span class="ember-who">{viewer.username}</span>
            {/if}
            <form method="post" action="/logout">
              <button type="submit" data-testid="signout">Sign out</button>
            </form>
          {:else}
            <a href={loginUrl(loginReturnTo)} data-testid="signin" aria-label="Sign in with Discord">Sign in</a>
          {/if}
        </nav>
      {/if}
    </div>
    {#if offerJoin}<a class="ember-join" href="/join">Join</a>{/if}
    <button class="ember-menu-button" type="button" popovertarget="site-menu" aria-label="Menu">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
    </button>
  </div>
</header>
