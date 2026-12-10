<script lang="ts">
import type { Snippet } from "svelte";

let {
  variant = "ghost",
  size = "md",
  type = "button",
  href,
  disabled = false,
  loading = false,
  loadingLabel = "Working…",
  disabledReason,
  ariaLabel,
  undoLabel = "change",
  fullWidth = false,
  onclick,
  children,
}: {
  variant?: "primary" | "ghost" | "quiet" | "saved" | "on-accent";
  size?: "sm" | "md" | "lg";
  type?: "button" | "submit" | "reset";
  href?: string;
  disabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  disabledReason?: string;
  ariaLabel?: string;
  undoLabel?: string;
  fullWidth?: boolean;
  onclick?: (event: MouseEvent) => void;
  children: Snippet;
} = $props();

let appearance = $derived(disabled && variant === "primary" ? "quiet" : variant);
let classes = $derived([
  "pill",
  appearance !== "ghost" && appearance,
  size !== "md" && size,
  fullWidth && "full-width",
]);
let accessibleLabel = $derived(
  loading
    ? undefined
    : ariaLabel && disabled && disabledReason
      ? `${ariaLabel} · ${disabledReason}`
      : ariaLabel,
);
let showSpinner = $state(false);

function handleClick(event: MouseEvent) {
  if (disabled || loading) event.preventDefault();
  else onclick?.(event);
}

$effect(() => {
  if (!loading) {
    showSpinner = false;
    return;
  }
  const timer = setTimeout(() => {
    showSpinner = true;
  }, 1000);
  return () => clearTimeout(timer);
});
</script>

{#snippet content()}
  {#if loading}
    {#if showSpinner}<span class="spinner" aria-hidden="true"></span>{/if}
    {loadingLabel}
  {:else}
    {@render children()}{#if disabled && disabledReason}{" · "}{disabledReason}{:else if variant === "saved"}<span class="undo">{" · "}{undoLabel}</span>{/if}
  {/if}
{/snippet}

{#if href !== undefined}
<a
  href={disabled || loading ? undefined : href}
  role={disabled || loading ? "link" : undefined}
  tabindex={disabled || loading ? 0 : undefined}
  aria-disabled={disabled || loading || undefined}
  aria-busy={loading || undefined}
  aria-label={accessibleLabel}
  onclick={handleClick}
  class={classes}
>{@render content()}</a>
{:else}
{#if type === "submit" && (disabled || loading)}<button type="submit" disabled hidden aria-label="Unavailable submit"></button>{/if}
<button
  class={classes}
  type={disabled || loading ? "button" : type}
  onclick={handleClick}
  aria-disabled={disabled || loading || undefined}
  aria-busy={loading || undefined}
  aria-label={accessibleLabel}
>
  {@render content()}
</button>
{/if}

<style>
  .pill {
    display: inline-flex; vertical-align: middle; align-items: center; justify-content: center;
    box-sizing: border-box; min-height: 44px; padding: 0 var(--space-5);
    border: 1px solid var(--t3); border-radius: var(--radius-pill);
    background: transparent; color: var(--t1);
    font-family: var(--font-ui); font-size: var(--text-ui); font-weight: var(--font-weight-semibold);
    font-stretch: var(--font-width-button); cursor: pointer; text-decoration: none;
  }
  .sm { min-height: 36px; padding-inline: var(--space-inset-room); font-size: var(--text-small); }
  .lg { min-height: 56px; padding-inline: var(--space-inset-card-lg); font-size: var(--text-body); }
  .full-width { box-sizing: border-box; width: 100%; }
  .undo { display: none; }
  .saved:focus-visible .undo { display: inline; }
  .spinner { width: 16px; height: 16px; margin-right: var(--space-2); border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; }
  @media (prefers-reduced-motion: no-preference) {
    .spinner { animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
  }
  .primary { background: var(--ember); border-color: transparent; color: var(--on-accent); }
  .quiet { background: var(--g2); }
  .saved { background: var(--ok-bg); border-color: var(--ok); color: var(--ok); }
  .on-accent { background: var(--on-accent); border-color: transparent; color: var(--t1); }
  .pill:focus-visible { outline: var(--focus-width) solid var(--focus-ring); outline-offset: var(--focus-offset); }
  .on-accent:focus-visible { outline-color: var(--focus-ring-on-accent); }
  .pill[aria-disabled="true"] { background: var(--g2); border-color: transparent; color: var(--t3); cursor: not-allowed; }
  @media (hover: hover) {
    .pill:not([aria-disabled="true"]):hover { background: var(--g2); text-decoration: underline; }
    .primary:not([aria-disabled="true"]):hover { background: var(--accent-hi); color: var(--on-accent); }
    .saved:not([aria-disabled="true"]):hover { background: var(--ok-bg); color: var(--ok); }
    .saved:not([aria-disabled="true"]):hover .undo { display: inline; }
    .on-accent:not([aria-disabled="true"]):hover { background: var(--on-accent); }
  }
  .pill:not([aria-disabled="true"]):active { box-shadow: inset 0 0 0 2px currentColor; }
  @media (forced-colors: active) {
    .pill { border-color: ButtonText; }
    .pill[aria-disabled="true"] { border-color: GrayText; }
    .pill:focus-visible { outline-color: Highlight; }
    .pill:not([aria-disabled="true"]):active { text-decoration: underline double; }
  }
</style>
