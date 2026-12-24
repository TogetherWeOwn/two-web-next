<script lang="ts">
import CalendarCard from "../../web/src/lib/CalendarCard.svelte";
import CalendarScreen from "../../web/src/lib/CalendarScreen.svelte";
import EmberShell from "../../web/src/lib/EmberShell.svelte";
import ErrorShell from "../../web/src/lib/ErrorShell.svelte";
import EventMissing from "../../web/src/lib/EventMissing.svelte";
import LiveSentence from "../../web/src/lib/LiveSentence.svelte";
import MembersDirectoryHeader from "../../web/src/lib/MembersDirectoryHeader.svelte";
import Recovery from "../../web/src/lib/Recovery.svelte";
import SelectedOffer from "../../web/src/lib/SelectedOffer.svelte";
import Shell from "../../web/src/lib/Shell.svelte";
import About from "../../web/src/routes/about/+page.svelte";
import Crossplay from "../../web/src/routes/tools/crossplay-checker/+page.svelte";
import Faq from "../../web/src/routes/faq/+page.svelte";
import Home from "../../web/src/routes/+page.svelte";
import HomeGuestIntro from "../../web/src/routes/HomeGuestIntro.svelte";
import Join from "../../web/src/routes/join/+page.svelte";
import Privacy from "../../web/src/routes/privacy/+page.svelte";
import Rules from "../../web/src/routes/rules/+page.svelte";

export let data: { component: string; props?: Record<string, unknown> };
</script>

{#each [({ About, CalendarCard, CalendarScreen, Crossplay, EmberShell, ErrorShell, EventMissing, Faq, Home, HomeGuestIntro, Join, LiveSentence, MembersDirectoryHeader, Privacy, Recovery, Rules, SelectedOffer, Shell } as Record<string, any>)[data.component]] as Component}<Component {...data.props} />{/each}
