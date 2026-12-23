<script lang="ts">
import ContentLeaf from "#lib/ContentLeaf.svelte";
import JoinNotice from "#lib/JoinNotice.svelte";
import Shell from "#lib/Shell.svelte";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../../../../src/seo";
import type { PageProps } from "./$types";

// Markup is compact on purpose: Svelte preserves source whitespace inside
// text while Hono JSX collapses it, so only compact markup renders the same
// bytes (same precedent as the archive page).
let { data }: PageProps = $props();
const { appUrl, faqs, lastReviewed, leafCss } = $derived(data);
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href="/faq.md" />
</svelte:head>

{#snippet accountJoin()}<div><span class="account-caption">Welcome, guest</span><a class="btn" href="/join">Join with Discord</a></div>{/snippet}
<Shell
  restoredWrite={data.restoredWrite}
  title="FAQ"
  canonical={canonicalUrl(appUrl, "/faq")}
  description={PAGE_DESCRIPTIONS.faq}
  theme="content"
  {leafCss}
  accountChrome={accountJoin}
>
  <ContentLeaf navCurrent="faq" headingId="faq-heading" heading="Frequently asked questions">
    <p class="strap">New here? Start here</p>
    <p class="lead">Short answers to what newcomers actually ask. If yours isn't here, ask in general or DM a moderator.</p>
    {#if lastReviewed}<p data-testid="faq-last-reviewed" class="strap">Last reviewed <time datetime={lastReviewed.iso}>{lastReviewed.label}</time></p>{/if}
    <div data-testid="faq-list">{#each faqs as group (group.sectionId)}<section aria-labelledby={group.sectionId}><h2 id={group.sectionId}>{group.section}</h2><div>{#each group.items as [question, answer, link] (question)}<div class="card"><h3>{question}</h3>{#if link?.href === "/join"}<JoinNotice />{/if}<p>{answer}{#if link}{" "}<a href={link.href}>{link.label}</a>{/if}</p></div>{/each}</div></section>{/each}</div>
    <JoinNotice />
    <p><a class="btn" href="/join" data-testid="faq-join">Join with Discord</a>{" "}<a href="/">Back to the homepage</a></p>
  </ContentLeaf>
</Shell>
