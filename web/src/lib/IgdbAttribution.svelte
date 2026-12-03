<script lang="ts">
let { gameUrl }: { gameUrl?: string } = $props();
</script>

<small><a href={gameUrl ?? "https://www.igdb.com"} rel="noreferrer">{gameUrl ? "View on IGDB.com" : "Game data by IGDB.com"}</a></small>

<style>
  small { display: block; font-size: var(--text-small, smaller); margin-block: 0.5em; }
  a { color: var(--color-lobby-muted, inherit); text-decoration: underline; }
</style>
