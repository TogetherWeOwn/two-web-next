<script lang="ts">
import type { Snippet } from "svelte";
import "./content-leaf.css";

// Markup is compact on purpose: Svelte preserves source whitespace inside
// text while Hono JSX collapses it, so only compact markup renders the same
// bytes (same precedent as the archive page).
let {
  navCurrent,
  headingId,
  heading,
  focusHeading = false,
  children,
}: {
  navCurrent: "about" | "faq" | "rules" | "privacy" | "terms";
  headingId: `${string}-heading`;
  /** Leave out when the children bring their own h1. */
  heading?: string;
  focusHeading?: boolean;
  children: Snippet;
} = $props();

const links = [
  { key: "about", href: "/about", label: "About" },
  { key: "faq", href: "/faq", label: "FAQ" },
  { key: "rules", href: "/rules", label: "House rules" },
  { key: "privacy", href: "/privacy", label: "Privacy" },
  { key: "terms", href: "/terms", label: "Terms" },
] as const;
</script>

<div class="content-layout">
  <nav class="content-nav" aria-label="Community information">{#each links as link (link.key)}<a href={link.href} aria-current={navCurrent === link.key ? "page" : undefined}>{link.label}</a>{/each}</nav>
  <section class="content-page" aria-labelledby={headingId}>{#if heading && focusHeading}<h1 id={headingId} tabindex="-1">{heading}</h1>{:else if heading}<h1 id={headingId}>{heading}</h1>{/if}{@render children()}</section>
</div>
