<script lang="ts">
import ProfileView from "#lib/ProfileView.svelte";
import AccountGameLists from "#lib/AccountGameLists.svelte";
import GuestGameList from "#lib/GuestGameList.svelte";
import SteamSettings from "#lib/SteamSettings.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<ProfileView
  member={data.member}
  profileVersion={data.games?.version}
  stats={data.stats}
  isOwner={data.isOwner}
  isModerator={data.isModerator}
  appUrl={data.appUrl}
  joinResult={data.joinResult}
  sharedGames={data.sharedGames}
  restoredWrite={data.restoredWrite}
>
  {#snippet ownerSettings()}
    {#if data.steam}
      <SteamSettings memberId={data.member.id} {...data.steam} />
    {/if}
    {#if data.games}
      <AccountGameLists {...data.games} />
    {/if}
    {#if data.guest}
      <GuestGameList games={data.guest.games} persisted={true} member={data.guest.offer} />
    {/if}
  {/snippet}
</ProfileView>
