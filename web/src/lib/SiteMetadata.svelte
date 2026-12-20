<script lang="ts">
import { SITE_DESCRIPTION, shareImageUrl } from "../../../src/seo";

const SITE_NAME = "Together We Own";

let {
  title,
  canonical,
  robots,
  description,
  shareTitle,
  shareImage,
  exactTitle,
  theme,
  scheduleStyles = true,
  homeFont = false,
  preloadFont = true,
  leafCss,
}: {
  title: string;
  canonical?: string;
  robots?: string;
  description?: string | null;
  shareTitle?: string;
  shareImage?: { url: string; alt: string };
  /** Rendered verbatim with no site-name suffix: pages whose Hono title
    already carries the site name (the homepage). Absent by default, so every
    existing page keeps its derived title byte-for-byte. */
  exactTitle?: string;
  theme: "home" | "event" | "content" | "join" | "profile" | "schedule";
  scheduleStyles?: boolean;
  homeFont?: boolean;
  preloadFont?: boolean;
  leafCss?: string;
} = $props();

const fullTitle = $derived(exactTitle ?? `${title} — ${SITE_NAME}`);
const share = $derived(shareTitle ?? fullTitle);
const imageUrl = $derived(canonical && (shareImage?.url ?? shareImageUrl(canonical)));
const imageAlt = $derived(shareImage?.alt ?? "Together We Own community logo");
const themeStylesheet = $derived(
  theme === "schedule" && scheduleStyles
    ? "/schedule-theme.css"
    : theme === "event"
      ? "/event-theme.css"
      : theme === "profile"
        ? "/profile-theme.css"
        : null,
);
</script>

<svelte:head>
  {#if robots}<meta name="robots" content={robots} />{/if}
  <title>{fullTitle}</title>
  <meta name="description" content={description || SITE_DESCRIPTION} />
  {#if canonical}
    <link rel="canonical" href={canonical} />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Together We Own" />
    <meta property="og:url" content={canonical} />
    <meta property="og:title" content={share} />
    {#if description}<meta property="og:description" content={description} />{/if}
    <meta property="og:image" content={imageUrl} />
    <meta property="og:image:alt" content={imageAlt} />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:image" content={imageUrl} />
    {#if shareImage}<meta name="twitter:image:alt" content={imageAlt} />{/if}
    <meta name="twitter:title" content={share} />
    {#if description}<meta name="twitter:description" content={description} />{/if}
  {/if}
  <link rel="alternate" type="application/rss+xml" title="Together We Own Events" href="/events.rss" />
  {#if theme === "content"}
    {@html leafCss ? `<style>${leafCss}</style>` : ""}
  {:else}
    <link rel="stylesheet" href="/styles.css" />
    {#if preloadFont}<link rel="preload" href={homeFont ? "/fonts/ember-home-sans-v1.woff2" : "/fonts/mona-sans-latin-wght.woff2"} as="font" type="font/woff2" crossorigin="anonymous" />{/if}
    <link rel="stylesheet" href="/theme.css" />
  {/if}
  {#if themeStylesheet}<link rel="stylesheet" href={themeStylesheet} />{/if}
</svelte:head>
