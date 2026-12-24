<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import MembersDirectoryAvatar from "#lib/MembersDirectoryAvatar.svelte";
import Tag from "#lib/Tag.svelte";
import { PROFILE_FIELD_IDS } from "../../../../src/profiles/presentation";
import { canonicalUrl } from "../../../../src/seo";
import type { PageProps } from "./$types";
import "./members.css";

let { data }: PageProps = $props();
const { q, page, members, newcomers, viewerId } = $derived(data);
const hrefFor = (toPage: number) => {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (toPage > 1) params.set("page", String(toPage));
  return params.size ? `/members?${params}` : "/members";
};
// A component-level <script> is Svelte's own; the island tag is markup.
const avatarIsland = '<script src="/islands/avatar.js" defer></' + "script>";
</script>

<EmberShell
  restoredWrite={data.restoredWrite}
  title={page > 1 ? `Members · page ${page}` : "Members"}
  canonical={canonicalUrl(data.appUrl, "/members")}
  robots="noindex, nofollow"
  description="Everyone in Together We Own who has signed in here."
  theme="schedule"
  scheduleStyles={false}
  mainClass="members-page"
  activeNav="members"
>
  <p class="strap">Members only</p>
  <h1>Who's here. <span>Say hi to the new ones.</span></h1>
  {#if newcomers.length}
    <section class="newcomers" aria-labelledby="newcomers-heading">
      <h2 id="newcomers-heading">New this week</h2>
      <ul role="list">
        {#each newcomers as member (member.id)}
          <li class="card">
            <MembersDirectoryAvatar name={member.name} {...member.avatar} />
            <h3><a href="/members/{member.id}">{member.name}</a></h3>
            <p>{member.day}</p>
            {#if member.id === viewerId}
              <Tag variant="you">You</Tag>
            {:else}
              <a class="btn secondary" href="https://discord.com/users/{member.id}" rel="noreferrer">Say hi<span class="sr-only"> to {member.name} on Discord</span></a>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  <form class="toolbar" method="get" action="/members" role="search">
    <label class="sr-only" for="member-search">Find a member by name</label>
    <input id="member-search" name="q" type="search" value={q} maxlength="80" placeholder="Find by name" autocomplete="off" />
    <button class="btn secondary" type="submit">Search</button>
    {#if q}<a href="/members">Clear search</a>{/if}
  </form>
  <div class="members-layout">
    <section aria-labelledby="members-heading">
      <h2 id="members-heading" class={q ? undefined : "sr-only"}>{q ? `Names with “${q}”` : "All members"}</h2>
      {#if members.length}
        <ul class="member-rows" role="list">
          {#each members as member (member.id)}
            <li>
              <MembersDirectoryAvatar name={member.name} {...member.avatar} />
              <div class="member-name">
                <a href="/members/{member.id}">{member.name}</a>
                {#if member.joined}<span>Joined {member.joined}</span>{/if}
              </div>
              <div class="member-games">{#each member.games as game, i (i)}<span>{game}</span>{/each}</div>
              {#if member.id === viewerId}<Tag variant="you">You</Tag>{:else if member.isNew}<Tag variant="ok">New</Tag>{/if}
            </li>
          {/each}
        </ul>
      {:else if page > 1}
        <p class="notice">There is nobody on this page. <a href={hrefFor(1)}>Back to the first page</a>.</p>
      {:else if q}
        <p class="notice">Nobody here has that name. Check the spelling, or <a href="/members">see everyone</a>.</p>
      {:else}
        <p class="notice">Nobody is listed yet.</p>
      {/if}
      {#if data.hasNext || page > 1}
        <nav class="member-pages" aria-label="Member pages">
          {#if page > 1}<a class="btn secondary" href={hrefFor(page - 1)} rel="prev">Previous page</a>{/if}
          <span>Page {page}</span>
          {#if data.hasNext}<a class="btn secondary" href={hrefFor(page + 1)} rel="next">Next page</a>{/if}
        </nav>
      {/if}
    </section>
    <aside class="card" aria-labelledby="list-note-heading">
      <h2 id="list-note-heading">About this list</h2>
      <p>It shows members who have signed in here at least once. Only signed-in members can see it.</p>
      <p>Rather not be on it? Hide yourself in your <a href="/profile#{PROFILE_FIELD_IDS.leaderboard_opt_out}">profile</a>.</p>
    </aside>
  </div>
  {@html avatarIsland}
</EmberShell>
