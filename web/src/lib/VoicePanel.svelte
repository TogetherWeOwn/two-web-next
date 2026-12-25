<script lang="ts">
import MembersDirectoryAvatar from "./MembersDirectoryAvatar.svelte";
import VoiceAge from "./VoiceAge.svelte";
import { visibleCount, type VoiceView } from "./voice-view";

let { view, eventDetail = false }: { view: VoiceView; eventDetail?: boolean } = $props();
const heading = $props.id();
let frozen = $derived(view.snapshot?.freshness === "frozen");
let title = $derived(
  eventDetail
    ? view.audience === "member"
      ? "Event voice rooms"
      : "Community voice"
    : view.snapshot && !frozen
      ? "In voice now"
      : "Voice rooms",
);
/** Only for current numbers, and for members only while someone is in a room they can see. */
let tag = $derived.by(() => {
  if (!view.snapshot || frozen) return undefined;
  if (view.audience === "guest") return "Live";
  return visibleCount(view.snapshot.rooms) > 0 ? "Mic-on" : undefined;
});
</script>

<aside aria-labelledby={heading} class:frozen>
  <div class="panel-head">
    <h2 id={heading}>{title}</h2>
    {#if tag}<span class="ember-tag live">{tag}</span>{/if}
    {#if view.snapshot && (frozen || eventDetail)}<p><VoiceAge snapshot={view.snapshot} /></p>{/if}
  </div>
  {#if !view.snapshot}
    <p class="note">Voice numbers are not available right now.</p>
  {:else if view.audience === "guest"}
    <p class="note">{view.snapshot.count} in voice{frozen ? " at last sync" : ""}</p>
    <a href="/join">View open voice rooms</a>
  {:else if view.snapshot.rooms.length === 0}
    <p class="note">No voice rooms to show.</p>
  {:else}
    {@const count = visibleCount(view.snapshot.rooms)}
    {#if count === 0}
      <p class="note">{frozen ? "The rooms you can see were quiet." : "It's quiet in the rooms you can see."}</p>
    {:else}
      <p class="note">{view.snapshot.rooms.length} visible {view.snapshot.rooms.length === 1 ? "room" : "rooms"} · {count} {count === 1 ? "person" : "people"}</p>
    {/if}
    <ul class="rooms" role="list">
      {#each view.snapshot.rooms as room}
        <li class="room" class:open={!frozen && room.count > 0}>
          <div>
            <h3>{room.name}</h3>
            <p class="count">{room.count} {room.count === 1 ? "person" : "people"}</p>
          </div>
          {#if room.occupants.length > 0}
            <ul class="avatars" role="list" aria-label="Members sharing their names" data-live-names>
              {#each room.occupants.slice(0, 4) as occupant}
                <li title={occupant.name}>
                  <MembersDirectoryAvatar name={occupant.name} src={occupant.avatarUrl} compact />
                  <span class="visually-hidden">{occupant.name}</span>
                </li>
              {/each}
              {#if room.occupants.length > 4}
                <li class="count">+{room.occupants.length - 4} more</li>
              {/if}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</aside>

<style>
  aside { padding: 20px 22px; border: 1px solid var(--ember-hair-2); border-radius: var(--two-radius-l); background: var(--ember-card); box-shadow: var(--ember-card-shadow); color: var(--two-color-text-primary); overflow-wrap: anywhere; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 10px; margin-bottom: 12px; }
  .ember-tag + p { flex-basis: 100%; }
  h2, h3, p { margin: 0; }
  h2 { font-size: var(--two-font-size-body); }
  h3 { display: flex; align-items: center; gap: var(--two-space-2); font-size: var(--two-font-size-small); }
  h2, h3 { font-weight: var(--two-font-weight-semibold); text-transform: none; letter-spacing: normal; }
  p, .count { color: var(--two-color-text-tertiary); font: var(--two-font-size-label)/1.55 var(--two-font-data); }
  .note:not(:last-child) { margin-bottom: 12px; }
  a::after { content: " →" / ""; }
  .live::before, .open h3::before { content: ""; flex: none; display: inline-block; inline-size: var(--two-size-live-dot); block-size: var(--two-size-live-dot); border-radius: var(--two-radius-pill); background: var(--two-color-state-ok); box-shadow: 0 0 10px var(--two-color-state-ok); }
  .live::before { margin-inline-end: 5px; }
  ul { padding: 0; margin: 0; list-style: none; }
  .rooms { display: grid; gap: 10px; }
  .room { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; border: 1px solid var(--ember-hair-2); border-radius: 12px; }
  .room .count { margin-top: 2px; }
  .open { border-color: color-mix(in srgb, var(--two-color-state-ok) 40%, transparent); background: color-mix(in srgb, var(--two-color-state-ok-bg) 32%, transparent); }
  .avatars { display: flex; align-items: center; }
  .avatars li + li { margin-inline-start: calc(-1 * var(--two-space-2)); }
  .avatars :global(.directory-avatar), .avatars .count {
    inline-size: var(--two-size-avatar-xs);
    block-size: var(--two-size-avatar-xs);
    border-radius: var(--two-radius-pill);
    box-shadow: 0 0 0 var(--two-size-box-stroke) var(--two-color-bg-surface);
  }
  .avatars :global(.directory-avatar) { font-size: 0; }
  .avatars .count { display: grid; place-items: center; inline-size: auto; padding-inline: var(--two-space-2); background: var(--two-color-bg-overlay); }
  .frozen .avatars { filter: grayscale(1); }
  .visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (forced-colors: active) {
    aside { border-color: CanvasText; }
    .live::before, .open h3::before { background: CanvasText; }
  }
</style>
