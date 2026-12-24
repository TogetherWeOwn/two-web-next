<script lang="ts">
import type { ComponentProps } from "svelte";
import type { HeaderSession } from "../../../src/env";
import CalendarScreen from "./CalendarScreen.svelte";

let {
  canonical,
  session,
  screen,
}: {
  canonical: string;
  session: HeaderSession | null;
  screen: ComponentProps<typeof CalendarScreen>;
} = $props();
</script>

<link rel="canonical" href={canonical} />
{#if !session && !screen.member && screen.loginReturnTo}
  <header hidden>
    <a data-testid="signin" href="/auth/discord?next={encodeURIComponent(screen.loginReturnTo)}">Sign in with Discord</a>
  </header>
{/if}
<CalendarScreen {...screen} />
