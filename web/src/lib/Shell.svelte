<script lang="ts">
import type { Snippet } from "svelte";
import SiteFooter from "#lib/SiteFooter.svelte";
import SiteHeader from "#lib/SiteHeader.svelte";
import SiteMetadata from "#lib/SiteMetadata.svelte";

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
  preloadFont = true,
  footerCredit,
  leafCss,
  activeNav,
  member = false,
  mainClass,
  loginReturnTo = null,
  accountChrome,
  authenticated = false,
  hideAccount = false,
  menuFallbackOnly = false,
  restoredWrite = false,
  children,
}: {
  title: string;
  canonical?: string;
  robots?: string;
  description?: string | null;
  shareTitle?: string;
  shareImage?: { url: string; alt: string };
  exactTitle?: string;
  theme: "home" | "event" | "content" | "join" | "profile" | "schedule";
  scheduleStyles?: boolean;
  preloadFont?: boolean;
  footerCredit?: Snippet;
  leafCss?: string;
  activeNav?: "home" | "events" | "event" | "leaderboard";
  member?: boolean;
  mainClass?: string;
  loginReturnTo?: string | null;
  /** Explicitly supplied session-aware chrome; the static shell never reads session state. */
  accountChrome?: Snippet;
  authenticated?: boolean;
  /** Drop the account area entirely, as Hono account={false} does on sessionless pages. */
  hideAccount?: boolean;
  menuFallbackOnly?: boolean;
  restoredWrite?: boolean;
  children: Snippet;
} = $props();

const themeClass = $derived(theme === "home" ? "homepage-theme" : `${theme}-theme`);
const shellClass = $derived(
  theme === "content"
    ? `base-theme ${themeClass}`
    : `base-theme bg-lobby-surface font-sans text-lobby-ink ${themeClass}`,
);
</script>

<SiteMetadata {title} {canonical} {robots} {description} {shareTitle} {shareImage} {exactTitle} {theme} {scheduleStyles} {preloadFont} {leafCss} />
<div class={shellClass} data-theme={theme}>
  <SiteHeader {activeNav} {member} {loginReturnTo} {accountChrome} {authenticated} {hideAccount} menuFallbackOnly={menuFallbackOnly || !activeNav || theme === "content"} />
  <main class={mainClass} id="main" tabindex="-1">{#if restoredWrite}<div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>{/if}{@render children()}</main>
  <SiteFooter {theme} {footerCredit} />
</div>
