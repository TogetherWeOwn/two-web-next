<script lang="ts">
import type { Snippet } from "svelte";

let {
  href,
  selected = false,
  count,
  children,
}: {
  href: string;
  selected?: boolean;
  count?: number;
  children: Snippet;
} = $props();
</script>

<a {href} aria-current={selected ? "true" : undefined}>
  {@render children()}
  {#if count !== undefined}<span class="count">{count}</span>{/if}
</a>

<style>
  @import "../ember-theme.css" reference;

  a {
    display: inline-flex;
    align-items: center;
    gap: --theme(--space-2);
    min-height: 36px;
    padding: 0 --theme(--space-inset-room);
    box-sizing: border-box;
    border: 1px solid var(--t3);
    border-radius: --theme(--radius-pill);
    color: var(--t2);
    font-family: --theme(--font-ui);
    font-size: --theme(--text-small);
    font-weight: --theme(--font-weight-medium);
    text-decoration: none;
    white-space: nowrap;
  }

  a[aria-current="true"] {
    background: var(--ember);
    border-color: transparent;
    color: var(--on-accent);
    font-weight: --theme(--font-weight-semibold);
  }

  .count { font-family: --theme(--font-data); }
  a:focus-visible { outline: --theme(--focus-width) solid var(--focus-ring); outline-offset: --theme(--focus-offset); }

  @media (hover: hover) {
    a:hover { text-decoration: underline; }
    a[aria-current="true"]:hover { color: var(--on-accent); }
  }
  a:active { text-decoration: underline double; }

  @media (forced-colors: active) {
    a { border-color: ButtonText; }
    a[aria-current="true"] { border-color: Highlight; text-decoration-line: underline; }
    a:focus-visible { outline-color: Highlight; }
  }
</style>
