<script lang="ts">
import type { Snippet } from "svelte";
import EmberFooter from "#lib/EmberFooter.svelte";
import EmberHeader, { type ActiveNav } from "#lib/EmberHeader.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";
import shellCss from "./ember-shell.css?url&no-inline";

let {
  title,
  canonical,
  robots,
  description,
  shareTitle,
  shareImage,
  exactTitle,
  theme,
  scheduleStyles,
  homeFont,
  activeNav,
  hideSignIn = false,
  hideJoin = false,
  hideName = false,
  loginReturnTo = null,
  mainClass,
  restoredWrite = false,
  footerCredit,
  children,
}: {
  title: string;
  canonical?: string;
  robots?: string;
  description?: string | null;
  shareTitle?: string;
  shareImage?: { url: string; alt: string };
  exactTitle?: string;
  theme: "home" | "event" | "content" | "join" | "profile" | "schedule" | "policy";
  scheduleStyles?: boolean;
  homeFont?: boolean;
  activeNav?: ActiveNav;
  /** For outage pages, and pages with nothing to sign in for. */
  hideSignIn?: boolean;
  hideJoin?: boolean;
  /** For pages that must not say who is signed in until a check passes. */
  hideName?: boolean;
  loginReturnTo?: string | null;
  mainClass?: string;
  restoredWrite?: boolean;
  footerCredit?: Snippet;
  children: Snippet;
} = $props();

// `content-theme` keeps the Hono leaf pages on a system font.
const themeClass = $derived(
  theme === "home" ? "homepage-theme" : theme !== "content" && `${theme}-theme`,
);
</script>

<SiteMetadata {title} {canonical} {robots} {description} {shareTitle} {shareImage} {exactTitle} {theme} {scheduleStyles} {homeFont} />
<svelte:head><link rel="stylesheet" href={shellCss} /></svelte:head>
<div class={["ember-shell base-theme", themeClass]} data-theme={theme}>
  <a class="skip-link" href="#main">Skip to content</a>
  <EmberHeader {activeNav} {hideSignIn} {hideJoin} {hideName} {loginReturnTo} />
  <main class={mainClass} id="main" tabindex="-1">
    {#if restoredWrite}<div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>{/if}
    {@render children()}
  </main>
  <EmberFooter credit={footerCredit} />
</div>
