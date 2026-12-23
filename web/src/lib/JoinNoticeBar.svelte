<script lang="ts">
import JoinNotice from "./JoinNotice.svelte";

let { wideOnly = false }: { wideOnly?: boolean } = $props();
</script>

<aside class="join-notice-bar" class:join-notice-wide={wideOnly} aria-label="Join notice"><JoinNotice /></aside>
