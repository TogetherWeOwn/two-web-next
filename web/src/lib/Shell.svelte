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
  /** Skip the calendar sheet when the page only uses the schedule palette. */
  scheduleStyles?: boolean;
  footerCredit?: Snippet;
  /** Inlined leaf CSS for the content shell; see SiteMetadata for why this
    arrives as load data instead of an import. */
  leafCss?: string;
  activeNav?: "home" | "events" | "event" | "leaderboard";
  /** Already-available membership from the page load; offers the board link. */
  member?: boolean;
  mainClass?: string;
  loginReturnTo?: string | null;
  /** Explicitly supplied session-aware chrome; the static shell never reads session state. */
  accountChrome?: Snippet;
  authenticated?: boolean;
  /** Drop the account area entirely, as Hono account={false} does on sessionless pages. */
  hideAccount?: boolean;
  /** Keep surfaces such as sign-in recovery on the fragment menu. */
  menuFallbackOnly?: boolean;
  /** Trusted root-layout display bit; shows the restored-write notice first in main. */
  restoredWrite?: boolean;
  children: Snippet;
} = $props();

const themeClass = $derived(theme === "home" ? "homepage-theme" : `${theme}-theme`);
// Content leaves are styled solely by the inlined leaf block (Hono parity):
// no Tailwind utilities here, so the served page needs nothing from the
// root-layout stylesheet the hook strips (transformContentLeafChunk). Every
// other theme keeps the Open Lobby chrome below.
const shellClass = $derived(
  theme === "content"
    ? `base-theme ${themeClass}`
    : `base-theme bg-lobby-surface font-sans text-lobby-ink ${themeClass}`,
);
</script>

<SiteMetadata {title} {canonical} {robots} {description} {shareTitle} {shareImage} {exactTitle} {theme} {scheduleStyles} {leafCss} />
<!-- Open Lobby chrome: colours resolve through src/app.css semantic tokens
  (bg-lobby-*/text-lobby-*/font-sans); no hard-coded palette values here. A
  restyle is a token swap in that one file. The content theme is the
  exception: it renders leaf-CSS classes only (see shellClass). -->
<div class={shellClass} data-theme={theme}>
  <SiteHeader {activeNav} {member} {loginReturnTo} {accountChrome} {authenticated} {hideAccount} menuFallbackOnly={menuFallbackOnly || !activeNav || theme === "content"} />
  <main class={mainClass} id="main" tabindex="-1">{#if restoredWrite}<div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>{/if}{@render children()}</main>
  <SiteFooter {theme} {footerCredit} />
</div>
