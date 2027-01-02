# Browse members, privacy, and leaderboards

Members can search the member directory, view the events leaderboard, and hide themselves from both surfaces through their profile privacy setting, while guests are redirected to sign in with no member data exposed.

## Sub-features

- `members-guest-gate` redirects guests from `/members` and `/leaderboards/members` to `/auth/discord`.
- `members-directory` lists signed-in members and filters by name on `/members`.
- `members-leaderboard` ranks members by going RSVPs on `/leaderboards/members`.
- `members-opt-out` removes a member from both `/members` and `/leaderboards/members` for other members and persists `leaderboard_opt_out: true` in Postgres.

## How to get to it (user POV)

- Open `/members` and search by name.
- Open `/leaderboards/members` to view rankings.
- Open `/members/<your-id>` or `/profile`, check **Hide me from the leaderboard and member list**, and save.

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with the baseline seed (`zxq-directoryprobe` and `w15-member` visible and ranked on the events board; `w15-moderator` visible in the directory).
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Guest gate.** Run `"$ctl" fetch --state "$run" --actor guest --no-redirect "/members"` and `"$ctl" fetch --state "$run" --actor guest --no-redirect "/leaderboards/members"`. Confirm both return `status: 302`, `location: "/auth/discord"`, and an empty body.
- **Directory search and leaderboard before opt-out.** Run `"$ctl" goto --state "$run" --tab dir --actor member --viewport desktop "/members"`, `"$ctl" wait --state "$run" --tab dir --role link --name "zxq-directoryprobe" --exact --nth 0`, `"$ctl" fill --state "$run" --tab dir --label "Find a member by name" --value "zxq"`, and `"$ctl" click --state "$run" --tab dir --role button --name "Search"`. Confirm `zxq-directoryprobe` appears and capture with `"$ctl" capture --state "$run" --tab dir --out "$proof/members-search-desktop"`. Open `"$ctl" goto --state "$run" --tab board --actor member --viewport desktop "/leaderboards/members"` and confirm `zxq-directoryprobe` is listed.
- **Opt out on own profile.** Run `"$ctl" goto --state "$run" --tab subj --actor subject --viewport mobile "/members/100000000000000101"`, `"$ctl" check --state "$run" --tab subj --role checkbox --name "Hide me from the leaderboard and member list"`, `"$ctl" wait --state "$run" --tab subj --ms 1100`, `"$ctl" click --state "$run" --tab subj --testid "profile-save"`, and `"$ctl" wait --state "$run" --tab subj --text "Profile saved."`. Capture `"$ctl" capture --state "$run" --tab subj --out "$proof/profile-optout-mobile"`.
- **Confirm hidden in second member views and Postgres.** Run `"$ctl" goto --state "$run" --tab dir --actor member --viewport desktop "/members"` and confirm `"$ctl" text --state "$run" --tab dir --role link --name "zxq-directoryprobe" --exact` returns `count: 0`. Run `"$ctl" goto --state "$run" --tab board --actor member --viewport desktop "/leaderboards/members"` and confirm `"$ctl" text --state "$run" --tab board --text "zxq-directoryprobe"` returns `count: 0`. Capture `"$ctl" capture --state "$run" --tab board --out "$proof/leaderboard-hidden-desktop"`. Run `"$ctl" db --state "$run" profiles` and confirm `zxq-directoryprobe` has `leaderboard_opt_out: true`.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- The profile form enforces an anti-bot minimum fill time (`PROFILE_MIN_FILL_MS`, 1000 ms). Wait at least `1100` ms between `goto` and clicking `--testid "profile-save"`, or the save will be silently ignored.
- On `/members` before searching, a recent member appears in both **New this week** and **All members**, so pass `--exact --nth 0` when matching their link before filtering.
- `/members` and `/leaderboards/members` fail closed (`503`) if `BOT_DATABASE_URL` lacks confirmed `web_v1.leaderboard_visibility` rows. `two-web.mjs start` seeds those tables automatically.
