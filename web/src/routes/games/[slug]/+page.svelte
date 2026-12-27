<script lang="ts">
import "#lib/facts.css";
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import GamePriceBlock from "#lib/GamePriceBlock.svelte";
import GameReviews from "#lib/GameReviews.svelte";
import GroupOpening from "#lib/GroupOpening.svelte";
import GuestGameList from "#lib/GuestGameList.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import SelectedOffer from "#lib/SelectedOffer.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import SteamStoreDetails from "#lib/SteamStoreDetails.svelte";
import WorldwideGameStats from "#lib/WorldwideGameStats.svelte";
import type { CommunityCounts, GameCountMetric } from "../../../../../src/games/community-counts";
import { GUEST_COPY_OFFER, GUEST_GAMES_PATH } from "../../../../../src/games/guest-games";
import type { GameDetails } from "../../../../../src/games/igdb-details";
import { IGDB_IMAGE_PATH } from "../../../../../src/games/igdb-images";
import { GAME_SHARE_IMAGE_SUFFIX } from "../../../../../src/games/routes";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const details: GameDetails | null = $derived(data.details);
const community: CommunityCounts | null = $derived(data.community);
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" });
const eventFormat = new Intl.DateTimeFormat("en", {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});
const numberFormat = new Intl.NumberFormat("en");
const thumbnailWidth = 555;
const thumbnailHeight = 312;
function gallerySizes(count: number) {
  const sizes: string[] = [];
  if (count >= 3) sizes.push("(40rem <= width <= 46rem) calc((100vw - 4rem) / 3)");
  if (count >= 2) sizes.push("(27.25rem <= width <= 46rem) calc((100vw - 3.25rem) / 2)");
  sizes.push("(max-width: 46rem) calc(100vw - 2.5rem)");
  const mainColumn = "(min(100vw, 76rem) - 4rem - clamp(1rem, 3vw, 2rem)) * 2 / 3";
  if (count >= 3) sizes.push(`(min-width: 62.125rem) calc((${mainColumn} - 1.5rem) / 3)`);
  const narrowColumn = "(100vw - 2.5rem - 3vw) * 2 / 3";
  sizes.push(
    `(max-width: 48rem) ${count >= 2 ? `calc((${narrowColumn} - .75rem) / 2)` : `calc(${narrowColumn})`}`,
    count >= 2 ? `calc((${mainColumn} - .75rem) / 2)` : `calc(${mainColumn})`,
  );
  return sizes.join(", ");
}
const communityRows: { metric: GameCountMetric; label: string }[] = [
  { metric: "owned", label: "Owned" },
  { metric: "played_this_month", label: "Played this month" },
];
const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const websiteLabels = {
  official: "Official site",
  facebook: "Facebook",
  twitter: "X / Twitter",
  twitch: "Twitch",
  instagram: "Instagram",
  youtube: "YouTube",
  reddit: "Reddit",
  discord: "Discord",
  bluesky: "Bluesky",
};

function multiplayerFeatures(mode: GameDetails["multiplayer"][number]) {
  const capacity = (label: string, count?: number) => (count ? `${label} (up to ${count})` : label);
  return [
    (mode.onlinemax ?? 0) > 1 && capacity("Online multiplayer", mode.onlinemax),
    (mode.offlinemax ?? 0) > 1 && capacity("Local multiplayer", mode.offlinemax),
    mode.onlinecoop && capacity("Online co-op", mode.onlinecoopmax),
    mode.offlinecoop && capacity("Local co-op", mode.offlinecoopmax),
    mode.lancoop && "LAN co-op",
    mode.campaigncoop && "Campaign co-op",
    mode.splitscreen && "Split screen",
    mode.splitscreenonline && "Online split screen",
    mode.dropin && "Drop-in play",
  ].filter((item): item is string => typeof item === "string");
}

const multiplayer = $derived(
  details?.multiplayer.flatMap((mode) => {
    const features = multiplayerFeatures(mode);
    return features.length ? [{ platform: mode.platform?.name, features }] : [];
  }) ?? [],
);
const related = $derived(
  details
    ? [
        { title: "DLC", games: details.dlcs },
        { title: "Expansions", games: details.expansions },
        { title: "Bundles", games: details.bundles },
        { title: "Editions", games: details.editions },
      ].filter(({ games }) => games.length > 0)
    : [],
);
const playtimes = $derived([
  { label: "Main story", seconds: details?.timeToBeat?.main },
  { label: "Main story and extras", seconds: details?.timeToBeat?.extras },
  { label: "Completionist", seconds: details?.timeToBeat?.completionist },
]);
const hasFacts = $derived(
  [
    data.platforms,
    data.genres,
    details?.developers,
    details?.publishers,
    details?.ageRatings,
    details?.modes,
    details?.perspectives,
    details?.themes,
    details?.franchises,
    details?.collections,
    details?.keywords,
    multiplayer,
  ].some((values) => values?.length) ||
    data.releaseDate ||
    playtimes.some((item) => item.seconds),
);
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href={`/games/${data.slug}.md`} />
</svelte:head>

{#snippet fact(label: string, values: readonly string[] | undefined)}
  {#if values?.length}
    <div><dt>{label}</dt><dd>{values.join(", ")}</dd></div>
  {/if}
{/snippet}

{#snippet gameLink(game: { slug: string; name: string })}
  <a href={`https://www.igdb.com/games/${game.slug}`} rel="noreferrer">{game.name}</a>
{/snippet}

{#snippet gallery(kind: string, images: GameDetails["screenshots"])}
  {#if images.length}
    {@const sizes = gallerySizes(images.length)}
    <h3>{kind}</h3>
    <ul class="gallery" role="list">
      {#each images as item, index}
        {@const medium = `${IGDB_IMAGE_PATH}/t_screenshot_med/${item.image_id}`}
        {@const small = `${IGDB_IMAGE_PATH}/t_logo_med/${item.image_id}`}
        {@const smallWidth = Math.max(1, Math.round(Math.min(284, 160 * item.width / item.height)))}
        {@const responsive = item.width >= thumbnailWidth && item.height >= thumbnailHeight &&
          item.width / item.height <= thumbnailWidth / thumbnailHeight}
        <li>
          <a href={`${IGDB_IMAGE_PATH}/t_1080p/${item.image_id}.jpg`}>
            <picture>
              <source type="image/avif"
                srcset={responsive ? `${small}.avif ${smallWidth}w, ${medium}.avif ${thumbnailWidth}w` : `${medium}.avif`}
                sizes={responsive ? sizes : undefined} />
              <img src={`${medium}.jpg`}
                srcset={responsive ? `${small}.jpg ${smallWidth}w, ${medium}.jpg ${thumbnailWidth}w` : undefined}
                sizes={responsive ? sizes : undefined}
                alt={`${data.name} ${kind === "Screenshots" ? "screenshot" : "artwork"} ${index + 1}`}
                width={thumbnailWidth} height={thumbnailHeight} loading="lazy" decoding="async" referrerpolicy="no-referrer" />
            </picture>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

<JsonLd testid="catalog-jsonld" json={data.jsonLd} />
<EmberShell title={data.search.title} canonical={data.canonical} theme="schedule" scheduleStyles={false} mainClass="game-page"
  loginReturnTo={data.guest?.games.length ? GUEST_COPY_OFFER : null}
  description={data.search.description}
  shareImage={{ url: data.canonical + GAME_SHARE_IMAGE_SUFFIX, alt: `${data.catalogTitle} on Together We Own` }}>
  {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  {#if data.gamesBrowseHref}<p class="crumb"><a href={data.gamesBrowseHref}>Browse all games</a></p>{/if}

  <header class="game-hero">
    {#if data.coverUrl}
      {@const cover = data.coverUrl.replace("/t_cover_big/", "/t_cover_small/")}
      {@const retinaCover = data.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/")}
      <picture class="game-cover">
        <source media="(max-width: 528px) and (max-width: calc(100vw + 90px - 5rem)) and (max-resolution: 2dppx)" srcset={`${cover} 1x, ${retinaCover} 2x`} />
        <img src={data.coverUrl} alt="" width="264" height="374" fetchpriority="high" referrerpolicy="no-referrer" />
      </picture>
    {/if}
    <h1 class="wrap-anywhere">{data.name}</h1>
  </header>

  {#if data.selectedOffer}
    <SelectedOffer name={data.name} slug={data.slug} offer={data.selectedOffer.offer} />
    {#if data.guest?.save}
      <form method="post" action={GUEST_GAMES_PATH} class="guest-save">
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="game" value={data.slug} />
        {#each Object.entries(data.guest.save) as [name, value] (name)}
          <input type="hidden" {name} {value} />
        {/each}
        <button type="submit" class="btn" aria-describedby="guest-save-note">Save this edition in this browser</button>
        <p id="guest-save-note" class="muted guest-save-note">Kept in a cookie in this browser for 365 days after you save it.</p>
      </form>
    {:else if data.guest?.saved}
      <p class="guest-save">This edition is saved in this browser.</p>
    {/if}
    <GroupOpening name={data.name} group={data.selectedOffer.group} />
  {/if}
  {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
  {#if data.prices || (data.dealsEnabled && data.deals.length)}
    <GamePriceBlock block={data.prices} deals={data.dealsEnabled ? data.deals : []} />
    {#if data.dealsEnabled}<p><a href="/deals">Browse all game deals</a></p>{/if}
  {:else if data.selectedOffer?.withheld}
    {#if data.dealsEnabled}<p><a href="/deals">Browse all game deals</a></p>{/if}
  {:else if data.dealsEnabled}
    <section class="card" aria-labelledby="game-deals">
      <h2 id="game-deals">Store offers</h2>
      <p>There are no {data.selectedOffer ? "other " : ""}verified offers for this game right now.</p>
      {#if data.steamFallbackUrl}
        <p class="wrap-anywhere"><a href={data.steamFallbackUrl} rel="noreferrer">{data.name} on Steam</a></p>
      {/if}
      <p><a href="/deals">Browse all game deals</a></p>
    </section>
  {/if}

  {#if data.guest && (data.guest.games.length || !data.guest.persisted)}
    <GuestGameList games={data.guest.games} persisted={data.guest.persisted} full={data.guest.full} returnTo={data.guest.returnTo} />
  {/if}
  {#if data.wishlistEnabled}
    <p><a href="/profile#account-games">{data.priceAlertsEnabled ? "Manage wishlist and price alerts" : "Manage your wishlist"}</a></p>
  {/if}

  <div class="game-layout">
    {@render gameInformation()}

    <div class="game-main">
      {#if data.about || data.summary}
        <section aria-labelledby="game-about">
          <h2 id="game-about">About {data.name}</h2>
          {#if data.about}<p>{data.about}</p>{/if}
          {#if data.summary}<p class="wrap-anywhere">{data.summary}</p>{/if}
        </section>
      {/if}

      {#if details?.screenshots.length || details?.artworks.length || details?.videos.length}
        <section aria-labelledby="game-media">
          <h2 id="game-media">Media</h2>
          {@render gallery("Screenshots", details.screenshots)}
          {@render gallery("Artwork", details.artworks)}
          {#if details.videos.length}
            <h3>Trailers and videos</h3>
            <ul class="link-rows" role="list">
              {#each details.videos as video}
                <li><a href={`https://www.youtube.com/watch?v=${video.video_id}`} rel="noreferrer">{video.name} on YouTube</a></li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}

      {#if details?.releases.length}
        <section aria-labelledby="game-releases">
          <h2 id="game-releases">Release dates</h2>
          <dl class="fact-tiles">
            {#each details.releases as release}
              <div>
                <dt>{release.platform}{release.region ? ` · ${release.region}` : ""}</dt>
                <dd>{release.date}{release.status ? ` · ${release.status}` : ""}</dd>
              </div>
            {/each}
          </dl>
        </section>
      {/if}

      {#if details?.baseGame || related.length}
        <section aria-labelledby="game-editions">
          <h2 id="game-editions">Add-ons and editions</h2>
          {#if details?.baseGame}
            <p>{details.editionTitle ?? data.name} · Base game {@render gameLink(details.baseGame)}</p>
          {/if}
          {#each related as group}
            <h3>{group.title}</h3>
            <ul class="chips" role="list">{#each group.games as game}<li>{@render gameLink(game)}</li>{/each}</ul>
          {/each}
        </section>
      {/if}

      {#if details?.similar.length}
        <section aria-labelledby="game-similar">
          <h2 id="game-similar">Similar games on IGDB</h2>
          <ul class="chips" role="list">{#each details.similar as game}<li>{@render gameLink(game)}</li>{/each}</ul>
        </section>
      {/if}

      {#if data.related.length}
        <section aria-labelledby="related-games">
          <h2 id="related-games">Similar games</h2>
          <ul class="chips wrap-anywhere" role="list">
            {#each data.related as game (game.slug)}
              <li><a href={`/games/${game.slug}`}>{game.name}</a></li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if data.upcomingEvents.length}
        <section aria-labelledby="game-events">
          <h2 id="game-events">Upcoming {data.name} events</h2>
          <ul class="link-rows" role="list">
            {#each data.upcomingEvents as event (event.eventKey)}
              <li>
                <a href={`/e/${encodeURIComponent(event.eventKey)}`}>{event.title}</a>
                <br /><time datetime={event.startsAt}>{eventFormat.format(new Date(event.startsAt))}</time>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if data.reviews && (data.reviews.writer || data.reviews.score || data.reviews.reviews.length || data.reviewNotice)}
        <GameReviews slug={data.slug} notice={data.reviewNotice} reviews={data.reviews} />
      {/if}

      <WorldwideGameStats steam={data.steamPopularity} igdb={details} ranks={data.ranks?.global} blended={data.ranks?.blended} />

      {#if data.steamStore}<SteamStoreDetails store={data.steamStore} name={data.name} />{/if}

      <section aria-labelledby="game-community">
        <h2 id="game-community">Community</h2>
        {#if community}
          <dl class="fact-tiles">
            {#each communityRows as { metric, label }}
              {@const count = community[metric]}
              {#if count != null}
                {@render fact(label, [`${numberFormat.format(count)}+ members on Steam`])}
              {/if}
            {/each}
          </dl>
        {/if}
        {#if data.ranks?.community.length}
          <h3>Community ranks</h3>
          <dl class="fact-tiles">
            {#each data.ranks.community as rank (rank.key)}
              <div>
                <dt>{#if rank.sortHref}<a href={rank.sortHref}>{rank.label}</a>{:else}{rank.label}{/if}</dt>
                <dd>Top {numberFormat.format(rank.tier)} · {rank.source}</dd>
              </div>
            {/each}
          </dl>
        {/if}
        {#if "activity" in data.crossplay}
          <h3>Crossplay · {data.crossplay.activity}</h3>
          <p>{data.crossplay.pools}</p>
          <p>{data.crossplay.note}</p>
        {/if}
        <p><a href={data.crossplay.href}>Crossplay checker</a></p>
        <h3>Find a squad</h3>
        <p><a class="btn" href={`/join?source=seo_game_${data.slug}`}>Join TWO Discord</a></p>
        <p><a href="/tools/timezone-planner#planner-lobby">Saturday TWO Open Lobby</a></p>
      </section>
    </div>
  </div>
</EmberShell>

{#snippet gameInformation()}
  {#if hasFacts || data.igdbUrl || details?.websites.length}
    <aside class="game-sidebar" aria-label="Game information">
      {#if hasFacts}
        <section class="card" aria-labelledby="game-facts">
          <h2 id="game-facts">Game details</h2>
          <dl class="fact-list">
            {@render fact("Platforms", data.platforms)}
            {#if data.genreLinks?.length}
              <div><dt>Genres</dt><dd>{#each data.genreLinks as { genre, href }, i (genre)}{i ? ", " : ""}{#if href}<a {href}>{genre}</a>{:else}{genre}{/if}{/each}</dd></div>
            {:else}
              {@render fact("Genres", data.genres)}
            {/if}
            {@render fact("Developer", details?.developers)}
            {@render fact("Publisher", details?.publishers)}
            {#if data.releaseDate}
              <div><dt>First release</dt><dd><time datetime={data.releaseDate}>{dateFormat.format(new Date(data.releaseDate))}</time></dd></div>
            {/if}
            {#each details?.ageRatings ?? [] as rating}
              {@render fact(rating.organization, [rating.rating, ...rating.descriptors])}
            {/each}
            {@render fact("Game modes", details?.modes)}
            {@render fact("Player perspectives", details?.perspectives)}
            {@render fact("Themes", details?.themes)}
            {@render fact("Franchises", details?.franchises)}
            {@render fact("Collections", details?.collections)}
            {#each multiplayer as mode}
              {@render fact(mode.platform ?? "Multiplayer", mode.features)}
            {/each}
          </dl>
          {#if details?.keywords.length}
            <details><summary>Keywords</summary><p>{details.keywords.join(", ")}</p></details>
          {/if}
          {#if details?.timeToBeat && playtimes.some((item) => item.seconds)}
            <h3>Time to beat</h3>
            <dl class="fact-list">
              {#each playtimes as item}
                {#if item.seconds}
                  {@render fact(item.label, [`${item.seconds < 360 ? "<0.1" : decimal.format(item.seconds / 3600)} hours`])}
                {/if}
              {/each}
            </dl>
            <p class="muted">{decimal.format(details.timeToBeat.count)} IGDB {details.timeToBeat.count === 1 ? "submission" : "submissions"}</p>
          {/if}
        </section>
      {/if}

      {#if data.igdbUrl}<IgdbAttribution gameUrl={data.igdbUrl} />{/if}

      {#if details?.websites.length}
        <section class="card" aria-labelledby="game-links">
          <h2 id="game-links">Official sites and social links</h2>
          <ul class="chips" role="list">
            {#each details.websites as site}
              <li><a href={site.url} rel="noreferrer">{websiteLabels[site.type.type]}</a></li>
            {/each}
          </ul>
        </section>
      {/if}
    </aside>
  {/if}
{/snippet}

<style>
  .guest-save { margin-block: 0 1rem; }
  .guest-save-note { margin: 0.5rem 0 0; }
  .crumb { margin: 0 0 1rem; font-size: var(--text-small); }
  .game-hero { margin-block-end: 1.75rem; }
  .game-hero:has(.game-cover) {
    display: grid;
    grid-template-columns: minmax(0, clamp(5rem, 14vw, 8.25rem)) minmax(0, 1fr);
    gap: clamp(1rem, 2.5vw, 1.75rem);
    align-items: center;
  }
  .game-hero h1 { margin: 0; }
  .game-cover img, .gallery img {
    display: block;
    width: 100%;
    height: auto;
    border-radius: var(--radius-m);
  }
  .game-cover img { aspect-ratio: 264 / 374; object-fit: contain; }
  .gallery a { display: block; }
  .gallery img { aspect-ratio: 555 / 312; object-fit: cover; }
  .game-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: clamp(1rem, 3vw, 2rem);
    margin-block: 1.75rem;
    overflow-wrap: anywhere;
  }
  .game-layout:has(.game-sidebar) { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
  .game-sidebar { grid-column: -2; grid-row: 1; display: grid; align-content: start; gap: 1rem; }
  .game-sidebar .chips { margin: 0; }
  .game-main > :global(section) { padding-block: 1.75rem; }
  .game-main > :global(section:first-child) { padding-block-start: 0; border-block-start: 0; }
  .game-layout h2 { margin-block-start: 0; }
  .game-sidebar h2 { font-size: var(--text-title); }
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
    gap: 0.75rem;
    margin: 0 0 1.25rem;
    list-style: none;
    padding: 0;
  }
  @media (max-width: 46rem) {
    .game-layout:has(.game-sidebar) { grid-template-columns: minmax(0, 1fr); }
    .game-sidebar { grid-column: 1; }
    .game-main { grid-row: 2; }
  }
</style>
