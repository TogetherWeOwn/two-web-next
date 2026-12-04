<script lang="ts">
import SiteFooter from "#lib/SiteFooter.svelte";
import type { Snippet } from "svelte";
import {
  MEMBER_PROFILE_ISLAND,
  PROFILE_AVATAR_TESTID,
  PROFILE_CANCEL_TESTID,
  PROFILE_COPY,
  PROFILE_EDIT_TESTID,
  PROFILE_EMPTY_COPY,
  PROFILE_ERROR_TESTID,
  PROFILE_FORM_TESTID,
  PROFILE_HONEY_FIELD,
  PROFILE_JOINED_TESTID,
  PROFILE_NAME_TESTID,
  PROFILE_NEW_MEMBER_COPY,
  PROFILE_NEW_MEMBER_CTA_TESTID,
  PROFILE_NEW_MEMBER_TESTID,
  PROFILE_OPENED_AT_FIELD,
  PROFILE_RANK_TESTID,
  PROFILE_SAVE_TESTID,
  PROFILE_VIEW_TESTID,
  profileAvatarSrcset,
  profileIsNewMember,
  profileJoinedMonth,
} from "../../../src/islands/contracts";
import {
  PROFILE_ERROR_IDS,
  PROFILE_FIELD_IDS,
  PROFILE_SHARE_DESCRIPTION,
  PROFILE_TIMEZONE_HELP_ID,
  profileFieldForErrorKey,
  profileInitials,
  statsDate,
  statsLabel,
  type ProfileFormValues,
} from "../../../src/profiles/presentation";
import {
  PROFILE_BIO_COUNT_ID,
  PROFILE_BIO_HINT_COPY,
  PROFILE_BIO_HINT_ID,
  PROFILE_GAMES_TEXT_COUNT_ID,
  PROFILE_GAMES_TEXT_HINT_COPY,
  PROFILE_GAMES_TEXT_HINT_ID,
  bioCountText,
  codePoints,
  gamesCountText,
  parseGamesText,
} from "../../../src/profiles/composition";
import type { MemberStats } from "../../../src/profiles/stats";
import { MEMBER_MILESTONES_CAP } from "../../../src/profiles/stats-limits";
import type { MemberView } from "../../../src/profiles/store";
import type { JoinResult } from "../../../src/return-journey";
import { canonicalUrl, shareImageUrl } from "../../../src/seo";
import Button from "./Button.svelte";
import Tag from "./Tag.svelte";

const PRIVACY_HELP_ID = "profile-leaderboard-privacy-help";

// Markup contract of ProfilePage (src/profiles/pages.tsx): the header bar,
// test ids and copy are shared, so the existing profile tests and islands
// apply. Member fields render through Svelte interpolation only — never
// {@html} — so a hostile username, bio or game name stays escaped text, like
// the Hono JSX render. Both write owners use the same form action URL.
let {
  member,
  stats = null,
  isOwner,
  isModerator = false,
  appUrl,
  joinResult = null,
  errors = null,
  values = null,
  statsDraftWarning = false,
  sharedGames = undefined,
  restoredWrite = false,
  ownerSettings,
}: {
  member: MemberView;
  stats?: MemberStats | null;
  isOwner: boolean;
  isModerator?: boolean;
  appUrl: string;
  joinResult?: JoinResult | null;
  errors?: Record<string, string> | null;
  values?: ProfileFormValues | null;
  statsDraftWarning?: boolean;
  /** Member's displayed game strings the viewer also plays; entries exactly
   * equal to a value render the shared marker. Absent (or empty) renders the
   * plain list: own profile and zero-shared never mark. */
  sharedGames?: string[];
  /** Trusted root-layout display bit for the restored-write notice. */
  restoredWrite?: boolean;
  ownerSettings?: Snippet;
} = $props();

const img = $derived(profileAvatarSrcset(member.id, member.avatar));
const joined = $derived(profileJoinedMonth(member.joinedAt ?? null));
const isNewMember = $derived(profileIsNewMember(member));
const canonical = $derived(canonicalUrl(appUrl, `/members/${member.id}`));
// Hono Layout renders the title raw with no site suffix (pinned by the
// seo-headers and public-route-meta suites): SiteMetadata's appended suffix
// would change tab text and share titles, so this head replicates the Hono
// profile head tag for tag instead.
const title = $derived(`${member.username} — Member profile`);
// A failed save re-renders with the submitted values, never the stored
// record; a fresh read renders the record. Same shape as the Hono
// ProfilePage values, so the island binder sees one form contract.
const form: ProfileFormValues = $derived(
  values ?? {
    bio: member.bio ?? "",
    games_text: member.games.join("\n"),
    timezone: member.timezone ?? "",
    leaderboard_opt_out: member.leaderboardOptOut ?? false,
  },
);
// Persisted baseline for the island: on a 422 the controls hold the rejected
// draft while these attributes hold the stored profile, so Cancel restores
// the record. Same contract as the Hono ProfilePage data-saved-* attrs.
const saved: ProfileFormValues = $derived({
  bio: member.bio ?? "",
  games_text: member.games.join("\n"),
  timezone: member.timezone ?? "",
  leaderboard_opt_out: member.leaderboardOptOut ?? false,
});
const gamesError = $derived(errors?.games ?? errors?.games_text);
// Exact-match set over the load's computed shared names: the match itself
// (trim + case-insensitive) lives in findSharedGames, shared with the Hono
// twin, so the view never re-derives it.
const sharedGameSet = $derived(new Set(sharedGames ?? []));
// Persistent composition feedback, seeded from the rendered values like the
// Hono ProfilePage twin. The island binder refreshes these same nodes.
const bioCount = $derived(bioCountText(codePoints(form.bio)));
const gamesCount = $derived(gamesCountText(parseGamesText(form.games_text)));
// A component-level <script> is Svelte's own; the island tags are markup.
const avatarIsland = '<script src="/islands/avatar.js" defer></' + "script>";
const compareIsland = '<script src="/islands/local-time-compare.js" defer></' + "script>";
const editorIsland = '<script src="/islands/member-profile.js" defer></' + "script>";
</script>

<svelte:head>
  <meta name="robots" content="noindex, nofollow" />
  <title>{title}</title>
  <meta name="description" content={PROFILE_SHARE_DESCRIPTION} />
  <link rel="canonical" href={canonical} />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Together We Own" />
  <meta property="og:url" content={canonical} />
  <meta property="og:title" content={title} />
  <meta property="og:description" content={PROFILE_SHARE_DESCRIPTION} />
  <meta property="og:image" content={shareImageUrl(canonical)} />
  <meta property="og:image:alt" content="Together We Own community logo" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content={shareImageUrl(canonical)} />
  <meta name="twitter:title" content={title} />
  <meta name="twitter:description" content={PROFILE_SHARE_DESCRIPTION} />
  <link rel="alternate" type="application/rss+xml" title="Together We Own Events" href="/events.rss" />
  <link rel="stylesheet" href="/styles.css" />
  <link rel="stylesheet" href="/theme.css" />
  <link rel="stylesheet" href="/profile-theme.css" />
</svelte:head>
<!-- Open Lobby chrome: colours resolve through web/src/app.css semantic
  tokens; the profile theme class matches the Hono Layout theme. -->
<div class="base-theme profile-theme" data-theme="profile">
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="bar profile-header-bar">
    <a class="brand" href="/">TWO</a>
    <div class="profile-header-actions">
      <nav aria-label="Primary">
        <a class="btn" href="/profile">Your profile</a>
        <a class="btn profile-secondary" href="/events">Events</a>
        {#if isModerator}
          <a class="btn profile-secondary" href="/admin" data-testid="profile-admin-link">
            Moderator admin
          </a>
        {/if}
      </nav>
      <form method="post" action="/logout" data-testid="profile-signout">
        <button type="submit" class="link">Sign out</button>
      </form>
      <form method="post" action="/logout/everywhere" data-testid="profile-signout-everywhere">
        <button type="submit" class="link">Sign out everywhere</button>
      </form>
    </div>
  </header>
  <main id="main" tabindex="-1">
    {#if restoredWrite}
      <div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>
    {/if}
    {#if joinResult}
      <p class="notice" role="status" data-testid="join-result">
        {#if joinResult === "added"}
          You are in. Finish Discord's rules screening before you can post.
        {:else}
          You are already in the server.{" "}
          <a href="/discord" data-testid="reinvite-link">Rejoin with the Discord invite</a>
        {/if}
      </p>
    {/if}
    <section class="profile-player" aria-labelledby="member-heading" data-testid={PROFILE_VIEW_TESTID}>
      <div class="profile-identity">
        <span data-testid={PROFILE_AVATAR_TESTID} data-avatar="" aria-hidden="true" class="avatar">
          {#if img}
            <img src={img.src} srcset={img.srcset} alt="" width="64" height="64" loading="eager" />
          {/if}
          <span data-avatar-initial="" class="avatar-initial" hidden={!!img}>
            {profileInitials(member.username)}
          </span>
        </span>
        <div>
          <h1 id="member-heading" tabindex="-1" data-testid={PROFILE_NAME_TESTID}>
            {member.username}
          </h1>
          <div class="profile-meta">
            <p class="profile-handle" data-testid="profile-handle">@{member.username}</p>
            {#if !stats?.joinedAt && joined}
              <p data-testid={PROFILE_JOINED_TESTID}>Joined {joined}</p>
            {/if}
            <p data-testid="profile-timezone">
              Timezone: {member.timezone ||
                (isOwner ? PROFILE_EMPTY_COPY.timezoneOwner : PROFILE_EMPTY_COPY.timezoneOther)}
            </p>
            <div data-local-time-compare={member.timezone ?? ""}>
              <button type="button" class="btn profile-secondary" hidden>
                Compare local times
              </button>
            </div>
          </div>
          <div class="profile-provenance" data-testid="profile-provenance"><Tag>From Discord</Tag></div>
        </div>
        {#if isOwner}
          <div class="profile-identity-actions" data-testid="profile-identity-actions">
            <Button href="#edit-heading">{PROFILE_COPY.edit}</Button>
          </div>
        {/if}
      </div>
      <div class="profile-details">
        <section aria-labelledby="profile-about-heading">
          <h2 id="profile-about-heading">About</h2>
          <p class="profile-bio" data-testid="profile-bio">
            {member.bio ||
              (isNewMember
                ? PROFILE_EMPTY_COPY.bioNew
                : isOwner
                  ? PROFILE_EMPTY_COPY.bioOwner
                  : PROFILE_EMPTY_COPY.bioOther(member.username))}
          </p>
        </section>
        <section aria-labelledby="profile-games-heading">
          <h2 id="profile-games-heading">Games</h2>
          <div data-testid="profile-games">
            {#if member.games.length > 0}
              <ul>
                {#each member.games as g}{#if sharedGameSet.has(g)}<li data-shared-game="true">{g}<span data-testid="profile-shared-marker">Shared</span></li>{:else}<li>{g}</li>{/if}{/each}
              </ul>
            {:else}
              <p>{isOwner ? PROFILE_EMPTY_COPY.gamesOwner : PROFILE_EMPTY_COPY.gamesOther}</p>
            {/if}
          </div>
        </section>
      </div>
    </section>
    {@html avatarIsland}
    {@html compareIsland}
    {#if isOwner}
      <section
        class="profile-panel profile-new-member"
        aria-labelledby="new-member-heading"
        data-testid={PROFILE_NEW_MEMBER_TESTID}
        hidden={!isNewMember}
      >
        <h2 id="new-member-heading">{PROFILE_NEW_MEMBER_COPY.heading}</h2>
        <p>{PROFILE_NEW_MEMBER_COPY.body}</p>
        <div class="actions">
          <a class="btn" href="#edit-heading" data-testid={PROFILE_NEW_MEMBER_CTA_TESTID}>
            {PROFILE_NEW_MEMBER_COPY.cta}
          </a>
          <a class="btn profile-secondary" href="/events">Find an event</a>
        </div>
      </section>
    {/if}
    {#if stats}
      {#if stats.membershipUnavailable}
        <section class="profile-panel" aria-labelledby="member-stats-heading" data-testid="profile-stats">
          <h2 id="member-stats-heading">Member stats</h2>
          <p class="profile-hint">Member stats unavailable right now.</p>
          <p class="profile-hint">
            <a href={`/members/${member.id}`}>Retry loading member stats</a>
            {#if statsDraftWarning} Reloading discards your unsaved changes.{/if}
          </p>
        </section>
      {:else}
        <section class="profile-panel" aria-labelledby="member-stats-heading" data-testid="profile-stats">
          <h2 id="member-stats-heading">Member stats</h2>
          <dl class="profile-stats-grid" class:has-voice-seeding={stats.voiceSeeding !== undefined}>
            {#if stats.rankKey}
              <div>
                <dt>Rank</dt>
                <dd data-testid={PROFILE_RANK_TESTID}>{statsLabel(stats.rankKey)}</dd>
              </div>
            {/if}
            {#if stats.joinedAt}
              <div>
                <dt>Joined</dt>
                <dd data-testid={PROFILE_JOINED_TESTID}>
                  <time datetime={stats.joinedAt.toISOString()}>{statsDate(stats.joinedAt)}</time>
                </dd>
              </div>
            {/if}
            {#if stats.tenureDays !== null}
              <div>
                <dt>Tenure</dt>
                <dd>{stats.tenureDays} {stats.tenureDays === 1 ? "day" : "days"}</dd>
              </div>
            {/if}
            <div>
              <dt>Membership</dt>
              <dd>{stats.isCurrentMember ? "Current member" : "Former member"}</dd>
            </div>
            <div>
              <dt>Milestones</dt>
              <dd>
                {stats.milestonesUnavailable
                  ? "Unavailable"
                  : stats.milestonesTruncated
                    ? `${stats.milestones.length}+`
                    : stats.milestones.length}
              </dd>
            </div>
            {#if stats.voiceSeeding}
              {@const { roomsSparked, streakDays, isFoundingRegular } = stats.voiceSeeding}
              <div>
                <dt>Rooms Sparked</dt>
                <dd>{roomsSparked ?? "Unavailable"}</dd>
              </div>
              <div>
                <dt>Lobby Starter streak</dt>
                <dd>{streakDays === null ? "Unavailable" : `${streakDays} ${streakDays === 1 ? "day" : "days"}`}</dd>
              </div>
              {#if isFoundingRegular}
                <div>
                  <dt>Badge</dt>
                  <dd><Tag>Founding Regular</Tag></dd>
                </div>
              {/if}
            {/if}
          </dl>
          <h3>Milestones</h3>
          {#if stats.milestonesUnavailable}
            <p class="profile-hint">Milestones unavailable right now.</p>
            <p class="profile-hint">
              <a href={`/members/${member.id}`}>Retry loading milestones</a>
              {#if statsDraftWarning} Reloading discards your unsaved changes.{/if}
            </p>
          {:else}
            {#if stats.milestonesTruncated}
              <p class="profile-hint">Showing the newest {MEMBER_MILESTONES_CAP} milestones.</p>
            {/if}
            {#if stats.milestones.length > 0}
              <ol class="profile-milestones">
                {#each stats.milestones as milestone}
                  <li>
                    <div>
                      <strong>{statsLabel(milestone.type)}</strong>
                      {#if milestone.detail}<p>{milestone.detail}</p>{/if}
                    </div>
                    <time datetime={milestone.occurredAt.toISOString()}>
                      {statsDate(milestone.occurredAt)}
                    </time>
                  </li>
                {/each}
              </ol>
            {:else}
              <p>No milestones yet.</p>
            {/if}
          {/if}
        </section>
      {/if}
    {/if}
    {#if isOwner}
      <section
        class="profile-panel profile-editor"
        aria-labelledby="edit-heading"
        data-testid={PROFILE_EDIT_TESTID}
        data-island={MEMBER_PROFILE_ISLAND}
        data-member-id={member.id}
        data-saved-bio={saved.bio}
        data-saved-games-text={saved.games_text}
        data-saved-timezone={saved.timezone}
        data-saved-leaderboard-opt-out={saved.leaderboard_opt_out ? "1" : "0"}
      >
        <h2 id="edit-heading" tabindex="-1">Edit your profile</h2>
        <div data-testid="profile-edit-control" hidden>
          <button class="btn" type="button" data-testid="profile-edit-again">Edit your profile</button>
        </div>
        {#if errors && Object.keys(errors).length > 0}
          <div role="alert" tabindex="-1" data-testid={PROFILE_ERROR_TESTID}>
            <ul>
              {#each Object.entries(errors) as [key, message]}
                {@const field = profileFieldForErrorKey(key)}
                <li>
                  {#if field}
                    <a href={`#${PROFILE_FIELD_IDS[field]}`}>{message}</a>
                  {:else}
                    {message}
                  {/if}
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        <form method="post" action={`/members/${member.id}`} data-testid={PROFILE_FORM_TESTID}>
          <input type="hidden" name="_method" value="PATCH" />
          <input type="hidden" name="leaderboard_opt_out" value="0" />
          <label class="profile-field">
            Bio{" "}
            <textarea
              id={PROFILE_FIELD_IDS.bio}
              name="bio"
              rows="4"
              value={form.bio}
              aria-invalid={errors?.bio ? "true" : undefined}
              aria-describedby={errors?.bio
                ? `${PROFILE_BIO_HINT_ID} ${PROFILE_BIO_COUNT_ID} ${PROFILE_ERROR_IDS.bio}`
                : `${PROFILE_BIO_HINT_ID} ${PROFILE_BIO_COUNT_ID}`}
            ></textarea>
          </label>
          {#if errors?.bio}
            <p id={PROFILE_ERROR_IDS.bio} class="error">{errors.bio}</p>
          {/if}
          <p class="profile-hint" id={PROFILE_BIO_HINT_ID}>{PROFILE_BIO_HINT_COPY}</p>
          <p class="profile-count" id={PROFILE_BIO_COUNT_ID}>{bioCount}</p>
          <label class="profile-field">
            Games (one per line){" "}
            <textarea
              id={PROFILE_FIELD_IDS.games_text}
              name="games_text"
              rows="4"
              value={form.games_text}
              aria-invalid={gamesError ? "true" : undefined}
              aria-describedby={gamesError
                ? `${PROFILE_GAMES_TEXT_HINT_ID} ${PROFILE_GAMES_TEXT_COUNT_ID} ${PROFILE_ERROR_IDS.games_text}`
                : `${PROFILE_GAMES_TEXT_HINT_ID} ${PROFILE_GAMES_TEXT_COUNT_ID}`}
            ></textarea>
          </label>
          {#if gamesError}
            <p id={PROFILE_ERROR_IDS.games_text} class="error">{gamesError}</p>
          {/if}
          <p class="profile-hint" id={PROFILE_GAMES_TEXT_HINT_ID}>{PROFILE_GAMES_TEXT_HINT_COPY}</p>
          <p class="profile-count" id={PROFILE_GAMES_TEXT_COUNT_ID}>{gamesCount}</p>
          <label class="profile-field">
            Timezone{" "}
            <input
              id={PROFILE_FIELD_IDS.timezone}
              name="timezone"
              value={form.timezone}
              placeholder="Europe/London"
              aria-invalid={errors?.timezone ? "true" : undefined}
              aria-describedby={errors?.timezone
                ? `${PROFILE_TIMEZONE_HELP_ID} ${PROFILE_ERROR_IDS.timezone}`
                : PROFILE_TIMEZONE_HELP_ID}
            />
          </label>
          {#if errors?.timezone}
            <p id={PROFILE_ERROR_IDS.timezone} class="error">{errors.timezone}</p>
          {/if}
          <p id={PROFILE_TIMEZONE_HELP_ID} class="profile-hint">{PROFILE_COPY.timezoneHelp}</p>
          <div data-device-timezone hidden>
            <button
              class="btn profile-secondary"
              type="button"
              data-device-timezone-use
              aria-describedby="profile-device-timezone-help"
            >
              {PROFILE_COPY.deviceTimezone}
            </button>
            <p id="profile-device-timezone-help" class="profile-hint">
              {PROFILE_COPY.deviceTimezoneHelp}
            </p>
          </div>
          <section class="profile-privacy" aria-labelledby="profile-privacy-heading">
            <h3 id="profile-privacy-heading">Privacy</h3>
            <label class="profile-field profile-switch">
              <span>Hide me from the member leaderboard</span>
              <input
                id={PROFILE_FIELD_IDS.leaderboard_opt_out}
                name="leaderboard_opt_out"
                type="checkbox"
                value="1"
                checked={form.leaderboard_opt_out}
                aria-invalid={errors?.leaderboard_opt_out ? "true" : undefined}
                aria-describedby={errors?.leaderboard_opt_out
                  ? `${PRIVACY_HELP_ID} ${PROFILE_ERROR_IDS.leaderboard_opt_out}`
                  : PRIVACY_HELP_ID}
              />
            </label>
            {#if errors?.leaderboard_opt_out}
              <p id={PROFILE_ERROR_IDS.leaderboard_opt_out} class="error">
                {errors.leaderboard_opt_out}
              </p>
            {/if}
            <p id={PRIVACY_HELP_ID} class="profile-hint">
              After you save, hiding removes you from every member leaderboard and its counts.
              Untick and save to show again.
            </p>
          </section>
          <div aria-hidden="true" class="sr-only">
            <label>
              Website <input name={PROFILE_HONEY_FIELD} tabindex="-1" autocomplete="off" />
            </label>
          </div>
          <input type="hidden" name={PROFILE_OPENED_AT_FIELD} value={String(Date.now())} />
          <div class="actions">
            <button class="btn" type="submit" data-testid={PROFILE_SAVE_TESTID}>
              {PROFILE_COPY.save}
            </button>
            {#if values}
              <a class="btn profile-secondary" href={`/members/${member.id}`} data-testid={PROFILE_CANCEL_TESTID}>{PROFILE_COPY.cancel}</a>
            {:else}
              <button class="btn profile-secondary" type="reset" data-testid={PROFILE_CANCEL_TESTID}>
                {PROFILE_COPY.cancel}
              </button>
            {/if}
          </div>
        </form>
        {@html editorIsland}
      </section>
      {@render ownerSettings?.()}
    {/if}
  </main>
  <SiteFooter theme="profile" />
</div>

<style>
  .profile-theme .profile-player {
    background: transparent; border: 0; padding-inline: 0;
  }
  .profile-theme .profile-identity {
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: var(--space-7); padding-bottom: var(--space-7);
    border-bottom: 1px solid var(--color-hair2);
  }
  /* G1's 120 px portrait on wide screens, 72 px on compact screens. */
  .profile-theme .profile-identity .avatar {
    width: 120px; height: 120px; border-radius: var(--radius-pill); overflow: hidden;
  }
  .profile-theme .profile-identity .avatar-initial {
    background: var(--g3); color: var(--t1); border: 0;
    font-size: var(--text-tile); font-weight: var(--font-weight-semibold);
  }
  .profile-theme #member-heading {
    margin: 0 0 var(--space-2); font-size: var(--text-hero); line-height: var(--leading-display);
    font-stretch: var(--font-width-display); font-weight: var(--font-weight-display);
    letter-spacing: var(--tracking-display); text-transform: none;
  }
  .profile-theme .profile-meta {
    gap: var(--space-2) var(--space-3); font: var(--text-label)/var(--leading-label) var(--font-data);
    letter-spacing: var(--tracking-label); text-transform: uppercase;
  }
  .profile-provenance { margin-top: var(--space-3); }
  .profile-identity-actions { align-self: end; }
  [data-local-time-compare] { flex-basis: 100%; }
  [data-local-time-compare]:has(> button[hidden]) { display: none; }
  .profile-meta [data-local-time-compare] > :global([role="status"]) { margin-top: var(--space-3); }
  /* Match the kit's A1 pill treatment without replacing island-owned controls. */
  .profile-theme :is(.profile-meta, .profile-editor) .btn {
    min-height: 44px; padding: 0 var(--space-5); border-radius: var(--radius-pill);
    font-size: var(--text-ui); font-weight: var(--font-weight-semibold);
    font-stretch: var(--font-width-button); text-transform: none; letter-spacing: normal;
  }

  .profile-theme .profile-editor {
    background: var(--g1); border-color: var(--color-hair2); border-radius: var(--radius-l);
  }
  .profile-theme .profile-panel {
    background-image: var(--ember-panel);
  }
  .profile-theme #edit-heading, .profile-theme #profile-privacy-heading {
    font-weight: var(--font-weight-display); text-transform: none;
  }
  .profile-theme .profile-stats-grid.has-voice-seeding {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  }
  .profile-theme #edit-heading { font-size: var(--text-h2); }
  .profile-theme .profile-editor .profile-field { font-weight: var(--font-weight-semibold); }
  .profile-theme .profile-field :is(input:not([type="checkbox"]), textarea) {
    background: var(--g0); color: var(--t1); border: 1px solid var(--color-border);
    border-radius: var(--radius-m); font: var(--text-ui)/var(--leading-body) var(--font-ui);
  }
  .profile-theme .profile-editor .profile-field input::placeholder { color: var(--t3); }
  .profile-theme .profile-editor :is(input, textarea)[aria-invalid="true"] { border-color: var(--danger); }
  .profile-theme .profile-editor :is(input, textarea):focus-visible {
    outline: var(--focus-width) solid var(--focus-ring); outline-offset: var(--focus-offset);
  }
  .profile-theme .profile-editor :global(.error) { color: var(--danger); font-size: var(--text-small); }
  .profile-theme .profile-privacy {
    margin-top: var(--space-6); padding: var(--space-inset-compact);
    background: var(--g2); border: 1px solid var(--color-hair2); border-radius: var(--radius-m);
  }
  .profile-theme #profile-privacy-heading { margin: 0; font-size: var(--text-h3); }
  .profile-theme .profile-privacy .profile-switch {
    margin: var(--space-2) 0 0; min-height: 44px; align-items: center; justify-content: space-between;
  }
  /* A12 treatment of the existing checkbox. Keep native keyboard and form semantics. */
  .profile-theme .profile-privacy .profile-switch input {
    appearance: none; display: grid; align-items: center; width: 44px; height: 24px;
    padding: 2px; background: var(--g3); border: 1px solid var(--t3);
    border-radius: var(--radius-pill); color: var(--t1); cursor: pointer;
  }
  .profile-theme .profile-privacy .profile-switch input::before {
    content: ""; width: 18px; height: 18px; border-radius: var(--radius-pill); background: currentColor;
  }
  .profile-theme .profile-privacy .profile-switch input:checked {
    justify-items: end; background: var(--ember); border-color: var(--ember); color: var(--on-accent);
  }
  .profile-theme .profile-privacy .profile-switch input[aria-invalid="true"] { border-color: var(--danger); }
  @media (hover: hover) and (forced-colors: none) {
    .profile-theme .profile-privacy .profile-switch input:hover { box-shadow: inset 0 0 0 1px currentColor; }
  }
  @media (forced-colors: none) {
    .profile-theme .profile-privacy .profile-switch input:active { box-shadow: inset 0 0 0 2px currentColor; }
  }
  @media (forced-colors: active) {
    .profile-theme .profile-privacy .profile-switch input { appearance: auto; outline-color: Highlight; }
    .profile-theme .profile-privacy .profile-switch input::before { content: none; }
  }
  @media (max-width: 48rem) {
    .profile-theme .profile-identity { grid-template-columns: minmax(0, 1fr); gap: var(--space-4); }
    .profile-theme .profile-identity .avatar { width: var(--space-10); height: var(--space-10); }
    .profile-theme .profile-identity .avatar-initial { font-size: var(--text-h3); }
  }
</style>
