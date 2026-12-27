<script lang="ts">
let {
  memberId,
  link,
  communityOptOut,
  canSync,
  notice,
  communityNotice = null,
}: {
  memberId: string;
  link: {
    syncOptIn: boolean;
    lastSyncedAt: string | null;
  } | null;
  communityOptOut: boolean;
  canSync: boolean;
  notice: string | null;
  communityNotice?: string | null;
} = $props();
</script>

{#snippet shownMember()}<input type="hidden" name="member" value={memberId} />{/snippet}

<section id="steam" class="card profile-panel" aria-labelledby="steam-heading">
  <h2 id="steam-heading">Steam</h2>
  {#if notice}
    <p role="status" class="notice">{notice}</p>
  {:else if link}
    <p>Steam account linked.</p>
  {/if}
  {#if link}
    <form method="post" action="/auth/steam/consent" aria-labelledby="steam-sync-label">
      {@render shownMember()}
      <input type="hidden" name="preference" value="steam" />
      <label class="profile-field profile-switch">
        <span id="steam-sync-label">Allow Steam library and playtime sync</span>
        <input type="checkbox" name="sync" value="1" checked={link.syncOptIn} aria-describedby="steam-sync-help" />
      </label>
      <p id="steam-sync-help" class="profile-hint">With sync on, we can import your games and total playtime automatically or when you select Sync now. Turning sync off removes imported Steam data.</p>
      <button type="submit" class="btn secondary">Save sync preference</button>
    </form>
    {#if link.syncOptIn}
      {#if link.lastSyncedAt}
        <p>Last synced <time datetime={link.lastSyncedAt}>{link.lastSyncedAt.slice(0, 10)} (UTC)</time></p>
      {/if}
      {#if canSync}
        <form method="post" action="/auth/steam/sync?from=profile" aria-labelledby="steam-sync-now">
          {@render shownMember()}
          <button id="steam-sync-now" type="submit" class="btn">Sync now</button>
        </form>
      {:else}
        <p>Steam sync is temporarily unavailable.</p>
      {/if}
    {/if}
    <form method="post" action="/auth/steam/unlink" aria-labelledby="steam-unlink" aria-describedby="steam-unlink-help">
      {@render shownMember()}
      <p id="steam-unlink-help" class="profile-hint">Unlinking removes the connection and any imported Steam data.</p>
      <button id="steam-unlink" type="submit" class="btn secondary">Unlink Steam</button>
    </form>
  {:else}
    <p>Link your Steam account to choose whether to import your Steam library and playtime.</p>
    <a class="btn" href="/auth/steam/login">Link Steam account</a>
  {/if}
</section>

<section id="community-counts" class="card profile-panel" aria-labelledby="community-counts-heading">
  <h2 id="community-counts-heading">Community counts</h2>
  {#if communityNotice}
    <p role="status" class="notice">{communityNotice}</p>
  {/if}
  <form method="post" action="/auth/steam/consent" aria-labelledby="steam-community-label">
    {@render shownMember()}
    <input type="hidden" name="preference" value="community-snapshots" />
    <label class="profile-field profile-switch">
      <span id="steam-community-label">Exclude my games from Community counts</span>
      <input type="checkbox" name="opt_out" value="1" checked={communityOptOut} aria-describedby="steam-community-help" />
    </label>
    <p id="steam-community-help" class="profile-hint">This covers your wishlists and any linked Steam library in future Community counts and ranks. It keeps your Steam sync preference.</p>
    <button type="submit" class="btn secondary">Save Community preference</button>
  </form>
</section>
