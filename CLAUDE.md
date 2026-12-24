# Rondo Sync

CLI tool that synchronizes member data from Sportlink Club to Laposta email marketing lists, Rondo Club WordPress, FreeScout, and more.

## Quick Reference

```bash
scripts/sync.sh people           # 4x daily: members, parents, photos
scripts/sync.sh nikki            # Daily: Nikki contributions to Rondo Club
scripts/sync.sh sponsit          # Weekly: Sponsit contacts to Rondo Club and Laposta
scripts/sync.sh freescout        # Daily: FreeScout customer sync
scripts/sync.sh teams            # Weekly: team sync + work history
scripts/sync.sh functions        # 4x daily: commissies + free fields (recent updates)
scripts/sync.sh functions --all  # Weekly: full commissies sync (all members)
scripts/sync.sh discipline       # Weekly: discipline cases
scripts/sync.sh all              # Full sync (all pipelines)
npm run install-cron             # Set up automated sync schedules
```

## Documentation

Detailed documentation lives in the **Rondo Developer docs site** (`~/Code/rondo/developer/`), under the `src/content/docs/sync/` section. A separate daily automation maintains those docs; see Documentation Maintenance below.

Run the dev server: `cd ~/Code/rondo/developer && npm run dev` → http://localhost:4321/sync/architecture/

## CRITICAL: Never Run Sync Locally

**Retired KNVB identities must retain their tracking tombstone.** A merged
person with a different surviving KNVB ID must never receive the old source's
fields or former-member status. `retireMemberIdentity()` records
`retired_into_knvb_id` and clears its active payload; `upsertMembers()` and
`deleteMember()` preserve that retirement through reimports and WordPress trash
cleanup. Do not delete or redirect the retired mapping to the active person.
When repairing a confirmed duplicate with two KNVB IDs, preserve the old ID and
membership history in Rondo and retire the source before lifting the merge guard.

**Sync scripts must only run on the production server.** Running locally causes duplicate entries because each machine has its own SQLite database with different `rondo_club_id` mappings.

```bash
ssh srv1.rondo
sudo -u rondo-sync -H bash
cd /srv/rondo-sync
scripts/sync.sh people    # or any other pipeline
```

Deploy code: `git push` then `ssh srv1.rondo "sudo -u rondo-sync -H git -C /srv/rondo-sync pull --ff-only"`

## Claude specific instructions
Prefer Read over `cat`, Grep over `grep/rg` in Bash, and Glob over `find` in Bash. Use Bash only for: running tests, executing build commands, git operations, and multi-step shell scripts. 

## Remote Server

IP: `81.24.6.19`, path: `/srv/rondo-sync/`
Connect with `ssh srv1.rondo`, then run sync commands as `rondo-sync` using sudo. The old VPS still hosts GlitchTip and Viscerno; do not shut it down.

The runtime uses Node 22.23.4 from `/usr/local/bin/node`. On Ubuntu 26.04, the
tested Playwright 1.66.1 configuration uses `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64`
in the private `.env`. Install its browser as `rondo-sync` with
`PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install chromium`.
Install the matching browser before switching dependencies. Keep the previous browser available for rollback.
Run tests with `DOTENV_CONFIG_PATH=/dev/null GLITCHTIP_DSN= npm test` so they do not
load production integration credentials or send synthetic monitoring events.

## Environment Variables

Required in `.env`:

```bash
SPORTLINK_USERNAME=          # Sportlink Club login
SPORTLINK_PASSWORD=          # Sportlink Club password
SPORTLINK_OTP_SECRET=        # TOTP secret for 2FA (base32)
LAPOSTA_API_KEY=             # Laposta API key
LAPOSTA_LIST=                # Primary Laposta list ID
LAPOSTA_LIST2=               # Optional additional lists (up to 4)
RONDO_URL=                   # WordPress site URL (https://...)
RONDO_USERNAME=              # WordPress username
RONDO_APP_PASSWORD=          # WordPress application password
RONDO_PERSON_TYPE=person     # Custom post type
OPERATOR_EMAIL=              # Receives sync reports
LETTERMINT_API_TOKEN=        # Lettermint API token
LETTERMINT_FROM_EMAIL=       # Verified sender email
FREESCOUT_API_KEY=           # FreeScout API key (optional)
FREESCOUT_URL=               # FreeScout URL (optional)
NIKKI_API_KEY=               # Nikki API key (optional)
NIKKI_URL=                   # Nikki URL (optional)
SPONSIT_URL=                 # Sponsit account URL
SPONSIT_USERNAME=            # Sponsit login email
SPONSIT_PASSWORD=            # Sponsit password
SPONSIT_OTP_SECRET=          # Base32 TOTP secret for unattended 2FA
LAPOSTA_SPONSIT_LIST=        # Dedicated Laposta list for active Sponsit contacts
SYNC_API_KEY=                # API key for programmatic sync endpoints (used by Rondo Club)
HEALTHCHECK_PEOPLE_URL=      # Optional: healthchecks.io ping URL for People sync dead-man's switch
                             # (add HEALTHCHECK_<PIPELINE>_URL per pipeline as needed)
RONDO_SYNC_HTTP_DEADLINE_MS= # Optional: hard total-time deadline per HTTP request (default 45000ms).
                             # Applies to every call through lib/http-client.js (Rondo Club + FreeScout).
```

## Twelve browser import

`scripts/sync.sh twelve --scheduled` checks club settings hourly as `rondo-sync` on the sync server.
It opens Twelve every two hours within the configured weekday windows, plus their closing hour.
The Rondo administrator edits these under Kassaomzet → Synchronisatie.
Use `scripts/sync.sh twelve` for an explicitly requested manual run outside the windows.
It requires `TWELVE_USERNAME`, `TWELVE_PASSWORD`, and `TWELVE_CLIENT_ID`.
The default range overlaps seven business days and includes today's unfinished day
through a fixed Amsterdam minute cutoff. A successful-run checkpoint catches up
outages. Never run the pipeline locally. Use `--from YYYY-MM-DD --to YYYY-MM-DD`
for a historical range (06:00 boundaries, exclusive end), `--snapshot <directory>`
to resume/replay an immutable snapshot, or `--dry-run` to validate without writes.

Three CSV exports must agree on identities, products, and screen row counts.
The daily Revenue and No Sale browser tables supply the original VAT amounts;
revenue and no-sale amounts/counts must reconcile before each Rondo import.
Failures retain their private 0700/0600 snapshots and stop without advancing the
checkpoint. Snapshots are retained for audit; monitor `data/twelve` disk usage.
The existing Rondo report ID is updated, preserving original PDF archives and
invoice claims. Closed historical days before Rondo's original reporting start
are not automatically billable. Open days remain provisional until after 06:00.

Tab settlement products repeat an earlier sale; exclude them from turnover while
retaining audit totals. Normalize cancellation signs once. Shared payments use
paid children; discounts already in Paid must not be subtracted twice. Keep
rational cents until daily rounding. Partial no-sales expose the amount and
category, not invented product allocations. No custom Twelve API access is used.
The optional `activity` v1 contract contains original basket IDs, local minute timestamps,
correction flags and allocated product revenue cents only. Shared children merge into
one basket; tab settlements, top-ups and other no-sales do not become purchases.
Allocate rounding cents back to baskets deterministically so each product matches
its existing daily cash/Businessclub total exactly. Never add customer/operator data.
Never commit source exports, browser session URLs or credentials. Tests use
synthetic fixtures. The former WordPress PDF/email importer is retired.

## Sponsit sync

Name handling is shared in `lib/person-name.js`: compare first name plus the
complete surname (`infix` + `last_name`) without guessing how a joined surname
should be split. Sponsit matching still requires email for fallback matches and
blocks ambiguity. Keep equivalent existing name layouts when updating contacts;
an actual Sponsit name change clears the obsolete infix. FreeScout and sponsor
Laposta exports include the infix in the surname. Sportlink sends an explicit
empty `infix` when the source no longer has one.

Primary sponsor passes are assigned per resolved Rondo person, across source
aliases with different emails. Preserve an existing eligible primary relation;
a manual primary pass takes precedence over Sponsit relations.

`npm run download-sponsit` refreshes the SQLite mirror only. `npm run sync-sponsit` also applies Rondo and Laposta changes. Use `npm run preview-sponsit-rondo` and `npm run preview-sponsit-laposta` before their corresponding `sync-*` apply commands.

Omit `is_primary` when appending a sponsor contact. Rondo defaults it to true for an empty list. Switch the primary contact only in the complete relationship PATCH once every person has resolved. The separate `is_primary_pass` flag still belongs in the append request.

Sponsit records with `type=company` become organization sponsors; records with `type=person` become personal sponsors linked to one Rondo person. Existing Sportlink people retain their own `person_type`; new external people are created through the sponsor-contact endpoint so a standalone sponsor contact cannot be left behind. Matching prefers stable relation IDs and otherwise uses email plus identity. An uncertain match blocks only that sponsor's relationship write and never removes an existing relation.

The dedicated Laposta list must expose `voornaam`, `achternaam`, `businessclub`, `bedrijfsnaam`, `sponsorvariant`, `sponsitcontactid`, `sponsitpersoonid`, and `islid`. Never remove the opt-out protections: upserts use `suppress_reactivation`, cleaned/unsubscribed relations are skipped, and automatic unsubscription is limited to active relations carrying a Sponsit source ID.

## Directory Layout

```
pipelines/     Pipeline orchestrators (entry points called by sync.sh)
steps/         Pipeline step scripts (download-*, prepare-*, submit-*, upload-*)
tools/         Inspection + maintenance scripts (show-*, cleanup-*, validate-*)
lib/           Shared libraries (DB layers, API clients, utilities)
config/        Configuration files (field-mapping.json, sportlink-fields.json)
scripts/       Shell scripts (sync.sh, install-cron.sh) + send-email.js
docs/          Documentation
```

## Code Patterns

### Module/CLI Hybrid

All scripts export functions AND work as CLI:

```javascript
async function runDownload(options) { /* ... */ }
module.exports = { runDownload };
if (require.main === module) { runDownload({ verbose: true }); }
```

### Logging

```javascript
const { createSyncLogger } = require('../lib/logger');
const logger = createSyncLogger({ verbose });
logger.log('Always shown');
logger.verbose('Only in verbose mode');
logger.error('Error messages');
```

### Error Handling

- Graceful failures with detailed logging
- Each pipeline step is non-critical (failures don't stop the pipeline)
- Exit codes: **`0` = success, `2` = partial (non-fatal per-item errors, e.g. one photo
  failed to download), `1` = fatal (download/prepare aborted, or the top-level catch).**
  The CLI derives partial-vs-fatal from the pipeline result: a non-`success` result with
  no `error` field is partial (`2`); one carrying `error` is fatal (`1`).
- **`sync.sh` treats `2` like `0` for the Healthchecks.io dead-man switch** — a partial run
  pings the success URL so the check stays green; only a fatal `1` pings `/fail`. This is
  deliberate: before 2026-07-01 a single photo-download failure made a whole people run exit
  `1`, which pinged `/fail` (Healthchecks "down") **and** sent a failure email even though
  members/parents/Laposta/Rondo Club all synced fine. Partial runs still send the operator
  alert email (any non-zero exit) and record `outcome='partial'` in the dashboard, so
  per-item errors stay visible — they just no longer trip the dead-man. If you add a new
  pipeline, mirror the `process.exitCode = result.error ? 1 : 2` pattern or it will
  false-alarm Healthchecks on every partial.

Onboarding source checks defer parked, rejected, aspirant, transfer, and otherwise
non-definitive Sportlink registrations. They stay incomplete and automatic onboarding remains
blocked, but they count as skipped rather than failed because waiting is the expected outcome.
Actual source fetch, validation, or write failures still make the People run partial.

## Editable sync schedules

Beheer → Sync schedules edits the ten automatic pipeline schedules in `data/sync-schedules.json` (private, atomic JSON writes). `lib/schedule-config.js` defines initial timings, validates saved settings and allowlists pipeline arguments. `lib/schedule.js` is shared by the minute dispatcher, dashboard and watchdog. Twelve opening windows remain in Rondo Club.

`npm run install-cron` imports existing timings and replaces only this checkout's exact pipeline cron entries with `scripts/scheduler-tick.sh`. It runs as `rondo-sync`, retains a private crontab backup and preserves unrelated jobs and UI edits. Unknown or duplicate legacy entries stop migration rather than silently changing timings. The tick's flock is closed before detached pipeline children are spawned; per-pipeline locks remain in `sync.sh`. Persistent dispatch state prevents a duplicate minute launch. Never run the dispatcher or installer locally.

Schedules support daily/weekly/monthly HH:mm slots and intervals that divide an hour. Fixed autumn wall times run once, nonexistent spring times and nonexistent monthly dates are skipped. No catch-up occurs after downtime. Disabled schedules do not auto-heal. A changed cadence resets missed-run checks until its first eligible slot. Form saves require authentication, a session CSRF token and the current configuration revision. Settings pages do not auto-refresh.

## Run Tracking + Self-Heal Watchdog

### Adding a pipeline means touching three places, not one

A new pipeline needs `new RunTracker('<name>')`, a `sync.sh` case, **and** an entry in
`ALL_PIPELINES` + `rerun_args_for()` in `scripts/heal-sync.sh`. Miss the third and the
pipeline runs completely unwatched — that is how `reverse`, `discipline`, `freescout`,
`freescout-conversations` and `sponsit` ended up outside the watchdog while it reported
"all healthy" on the three it did know about (found 2026-07-23).

**The dashboard name is not always the sync.sh argument.** `freescout-conversations`
records under that name but is invoked as `sync.sh conversations`; `functions-full` is
`sync.sh functions --all --with-invoice`. `rerun_args_for()` is the only mapping — do not
assume the strings match, or the heal will re-run the wrong thing (or nothing).

```bash
scripts/heal-sync.sh --all      # sweep every known pipeline (what the hourly routine runs)
scripts/heal-sync.sh --list     # print known pipelines
scripts/heal-sync.sh people     # single pipeline
```

### Staleness: outcome-checking cannot see a pipeline that stopped running

Checking the latest run's *outcome* is blind to a pipeline that never runs at all — no run
means no row, and "no row" looks exactly like a healthy idle pipeline. That is how `nikki`
sat dead for eight weeks (2026-05-29 → 2026-07-23) with a live crontab entry and zero
alerts: a **root-owned `.sync-nikki.lock`** made `sync.sh` die at `exec 200>"$LOCKFILE"`
with "Permission denied" *before* `RunTracker` opened, so there was never anything to fail.

**If a pipeline goes silent, check lockfile ownership first:** `ls -la /srv/rondo-sync/.sync-*.lock`.
Every lock must be `rondo-sync:rondo-sync`. One `sync.sh <pipeline>` run as root (instead of
`sudo -u rondo-sync -H`) permanently wedges that pipeline's cron.

`heal-sync.sh` now compares each pipeline's newest `started_at` against a per-pipeline
`stale_after_hours_for()` budget from the editable schedule and prints a
`STALE` line plus a single summary line:

```
heal[nikki]: STALE — newest run started 55d ago, expected one within 30h
heal: STALE PIPELINES (2): nikki(55d) teams(12d)
```

Staleness **never triggers a heal** — a pipeline that has not run has not failed, and
re-running it could be wrong (deliberately disabled, host maintenance). It reports; a human
decides. Exit codes are unchanged so the hourly routine's parsing keeps working.

`stale_after_hours_for()` reads the same configuration as the dispatcher. Do not add separate hardcoded timing budgets.

### Retention is tiered — a flat age cutoff cannot serve both ends of the cadence range

`lib/run-tracker.js` `_cleanup()` (called on every `startRun`) keeps a run if **any** of:
it is newer than `RETENTION_RECENT_DAYS` (3); it is a `failure`/`partial` newer than
`RETENTION_FAILURE_DAYS` (90); or it is among the newest `RETENTION_KEEP_PER_PIPELINE` (25)
for its own pipeline. `running` rows are never swept here — `_markStaleRunning()` owns those.

The per-pipeline floor is load-bearing, for two reasons:
1. **Sparse pipelines stay watchable.** Under the old flat 3-day sweep the weekly
   `functions-full` row was deleted ~4 days before its next run, so `heal-sync.sh` read
   "no runs recorded yet" most of the week and its effective heal window was 3 days, not 7.
2. **It prevents a stale-failure re-heal.** Keeping failures for 90 days while sweeping
   successes at 3 would let an old failure become the *latest* row once the newer success
   aged out — and the watchdog would re-heal an episode that already recovered. The floor
   guarantees the newer success outlives the older failure. `test/run-tracker-retention.test.js`
   pins this case specifically.

Note `lib/dashboard-db.js` resolves `data/dashboard.sqlite` from `process.cwd()` **once at
require time** — that is why the retention test chdirs before its requires and shares one
temp DB across cases.

## Rondo Club API Gotchas

**Required fields on native field updates:** When updating a person via PUT, `first_name` and `last_name` are always required, even for single-field updates. Partial native field updates require a GET first.

**Source-owned empty values must be sent explicitly, but only when the source field was present.** Omitting a canonical field from a PUT preserves its existing Rondo Club value. For Sportlink-owned fields that can legitimately become empty, include `null` when a complete source response explicitly contains an empty value. `preparePerson()` therefore writes `spelactiviteit: null` for `KernelGameActivities: ''`, normalizes repeated whitespace such as `Veld -  Algemeen`, but omits `spelactiviteit` when the property itself is absent. The individual `/general` response is partial and omits `KernelGameActivities` and `AgeClassDescription`. With `--fetch`, obtain a fresh exact-ID SearchMembers result first, validate both fields are present, and overlay `/general` on that result. An absent active match is retried with the inactive status filter. Failed, ambiguous, or incomplete fresh searches must stop before person updates; never fall back to a stale activity or treat a missing property as empty. Runs without `--fetch` use the stored bulk snapshot.

**Individual sync completion uses the hash returned by `upsertMembers()`.** `preparePerson()` returns a payload, not a source hash. After upserting the prepared member, use the returned tracking row's `source_hash` for conflict resolution and `updateSyncState()`. Passing `prepared.source_hash` writes `NULL` as the completed hash and makes the next People run process the same member again.

**Reverse-sync pending rows must be refreshed before browser writes.** A user can save an intermediate contact layout and correct it before the five-minute reverse-sync run. `runReverseSyncMultiPage()` re-reads each pending Rondo person and marks queued values that no longer match the current canonical field as `superseded_at`; only rows with both `synced_at IS NULL` and `superseded_at IS NULL` may reach Sportlink. Never mark obsolete rows as synced: that corrupts the audit trail and makes `hasRecentSyncedNoOp()` suppress a future legitimate value.

**Reverse-sync change detection retries transient Rondo Club reads.** `fetchModifiedMembers()` must use `rondoClubRequestWithRetry()`, which retries 5xx responses, socket timeouts, hard request deadlines, DNS lookup failures, and connection resets with bounded 1s/2s/4s backoff. Permanent 4xx errors fail immediately. This keeps a short production API stall from failing the five-minute reverse-sync run without hiding authentication or validation failures.

**Reverse-sync date verification must normalize Sportlink's Dutch display value.** Sportlink saves an ISO `datum_vog` value but renders it back in edit mode as a localized date such as `4 sept 2026`. Keep both `sep` and Sportlink's four-letter `sept` in `dutchDateToISO()`; a literal comparison makes a successful write look failed and retries the same queued change every five minutes.

**Existing parent slots change only from an explicit Rondo e-mail audit event.** A mismatch between a Sportlink parent slot and Rondo `email_1` is not evidence of drift: the slot may intentionally use `email_2`. For `email_primary`, `email_secondary`, `email_promoted`, or `email_removed`, queue the exact audited old-to-new replacement for every current child relationship. The writer must find exactly one slot with the old address and a compatible parent name, change only that slot's e-mail input, preserve its name and phone, and verify all three values after saving. Historical mappings or generic person modifications must never authorize this overwrite. New UI-created parent relationships remain a separate full-slot job. Notify Rondo's e-mail audit fields only after every child job for that parent is resolved; callback failure must not turn an already completed Sportlink write back into a retry.

**Relationship type term IDs:** The `relationship_type` taxonomy in WordPress has these term IDs (verified in production):
- `2` = Parent (the related person is a parent of this person)
- `3` = Child (the related person is a child of this person)
- `4` = Sibling

These are defined as `RELATIONSHIP_TYPE` constants in `steps/submit-rondo-club-sync.js`. Do NOT use hardcoded integers. Rondo Club's `class-inverse-relationships.php` automatically creates bidirectional and sibling relations server-side when valid type IDs are used.

**Rondo Club API docs** are in the developer docs site at `~/Code/rondo/developer/src/content/docs/api/`.

**HTTP client has a hard total-time deadline — don't bypass it.** Every call to Rondo Club + FreeScout goes through `lib/http-client.js:makeRequest`, which enforces both a socket-idle `timeout` AND a total-time `deadline` (default 45s, configurable via `RONDO_SYNC_HTTP_DEADLINE_MS` or per-call). The deadline exists because on 2026-05-28 a single PUT through Cloudflare hung for 20+ minutes — the socket-idle handler never fired because the connection was technically active, and SIGTERM couldn't kill the process because Node was awaiting a Promise that never settled. If you write a new client or add a raw `https.request`/`fetch`/`axios` somewhere, give it the same deadline-with-single-settle pattern or you'll reintroduce the hang. Deadline rejections look like `Error: Request deadline exceeded: <apiName> did not complete within <N> seconds` with `code: 'ERR_REQUEST_DEADLINE'` — per-member catches treat them as normal errors and the pipeline continues.

## Sportlink Patterns

### Always use `SportlinkSession` for browser work — never call `chromium.launch + loginToSportlink` directly

`lib/sportlink-session.js` owns Playwright launch + login. It transparently:
- Reuses an in-process page across multiple step calls (pass `sharedPage` option).
- Loads a disk-cached `storageState` (`data/sportlink-storage-state.json`) so cron-launched processes skip the 30–60s OTP login dance.
- Coordinates concurrent refreshes via an O_EXCL lockfile so two cron ticks don't both burn a TOTP code.
- Exposes `session.relogin()` for the mid-run reauth path; uses the same lock so the new state is persisted for siblings.

Bypassing it (raw `chromium.launch + loginToSportlink`) re-introduces the per-process login burn AND the TOTP-collision class of bug that shows up as `Login failed: Could not find dashboard element` when multiple syncs overlap. Every existing step file uses it (`steps/download-*-from-sportlink.js`, `pipelines/sync-individual.js`, `pipelines/sync-former-members.js`, `steps/submit-rondo-club-player-history.js`). Stay consistent.

### Stale-session self-heal — pass the `session` (not just the `page`) to `runDownload`

A *partially*-valid cached session is the nastiest Sportlink failure mode: the cookies load `/` and `/dashboard` fine, so `SportlinkSession._tryReuse` (which only probes the root URL) accepts them — but navigating to `/member/search` silently 30x-redirects back to `/dashboard`, where the member download waits 20s for a `#btnShowMore` that isn't there and dies. `steps/download-data-from-sportlink.js` detects this (`page.url()` not on `/member/search` after navigation) and recovers via `invalidateCachedSession()` + `session.relogin()`. **For that recovery to fire on the pipeline path, the caller must pass `session: sportlinkSession` alongside `page:` — `runDownload` keys the self-heal off having a session handle.** `pipelines/sync-people.js` and `pipelines/sync-all.js` do this; a new pipeline that passes only `page:` silently loses the self-heal and will fail the 06:00 (first-of-day) run whenever the cached session goes stale overnight (diagnosed 2026-06-08).

`session.relogin()` calls `this._context.clearCookies()` **before** `_login()`. This is load-bearing: `loginToSportlink` navigates to `/`, and with the stale cookies still present Sportlink stays "authenticated" and redirects to `/dashboard`, so the `#username` login form never renders (45s `waitForSelector` timeout). `invalidateCachedSession()` only deletes the on-disk `storageState` — it does NOT touch the live browser context. Don't remove the `clearCookies()` call.

`SportlinkSession.getPage()` must also close its browser when initial context creation or login throws. Most callers only enter their own `try/finally` after `getPage()` resolves. Without the cleanup inside `getPage()`, a failed OTP login leaves Chromium and Node alive indefinitely, so `sync.sh` keeps the pipeline flock forever even though the run tracker and summary already say the run finished. The dashboard launch endpoint waits briefly for `sync.sh` to exit so lock contention and other immediate failures are shown instead of a false “Started”.

### `#btnShowMore` can load `disabled` — wait for enabled state, don't just click

The advanced-search toggle (`#btnShowMore`) on `/member/search` opens the panel holding the union-teams checkbox + search field. It renders **visible but `disabled`** (`data-test-disabled="true"`) for 30s+ when Sportlink's member-search component initialises slowly. Waiting only for visibility (`waitForSelector('#btnShowMore')`) then `click()` makes Playwright burn its 30s actionability timeout on "element is not enabled" and aborts the whole download (0 members). Rare (seen 2026-04-24, 2026-06-09) but fatal to the run. `steps/download-data-from-sportlink.js:openAdvancedSearch` gates on `#btnShowMore:not([disabled])` (matches only once enabled) and reload-retries up to 3× — a fresh page load clears the stuck state. Both the initial open and per-term recovery (`setupSearchPage`) go through it; keep new call sites on that helper rather than re-adding a bare `click('#btnShowMore')`.

### `/navajo/entity/common/clubweb/*` endpoints reject direct `page.request.get()` calls with 401

The Sportlink SPA's data endpoints require an in-page auth header that Playwright's `page.request.get(...)` doesn't carry. Direct fetches always return 401, even from a fully-logged-in browser context.

The working pattern (used by every Sportlink fetch in the repo): trigger the SPA to make the request itself — navigate to the matching member-details URL, optionally interact with UI to drive parameters (e.g. click the "Show inactive" toggle), and intercept the response with `page.waitForResponse(url => url.includes('/navajo/.../EndpointName'))`. See `fetchMemberTeamMemberships`, `fetchMemberFunctions` in `steps/download-functions-from-sportlink.js` for canonical examples. **Don't try to call the endpoints directly** — you'll just waste a TOTP code chasing a 401 that has no auth-side fix.

### Team download authentication recovery

`runTeamDownload()` captures exact GET responses for both team lists and all roster endpoints. An initial 401 may be followed by a successful SPA retry; if the response wait expires after a 401 or the page visibly reports an expired session, `readTeamPage()` calls `session.relogin()` once and re-reads every response for that page. Shared callers must pass `session` alongside `page` and retain ownership of closing it. A failed or malformed roster must abort before `clearTeamMembers()` so it cannot replace the cache with a partial snapshot.

### Player-history quarantine — manual skip list for Sportlink-broken members

`fetchPlayerHistoryWithRetry()` retries a missing membership panel once after
`SportlinkSession.relogin()`, keeping strict source validation on both attempts.
Pass the shared `session` alongside `page` from `sync-all` so recovery works there
too; the caller still owns that shared session. Sportlink's visible “Er is geen
persoon gevonden met deze relatiecode” message raises
`ERR_SPORTLINK_MEMBER_NOT_FOUND` immediately, including in non-strict reads.
It must not trigger reauthentication, become an empty history, or automatically
quarantine the person. Verify their current source identity before deciding how
to repair the tracking record.

Sportlink's `/member/member-details/{knvb_id}/memberships` SPA hangs forever for some members' data (verified against the Sportlink UI, not our code). Without intervention every player-history run wastes a 45s navigation timeout + a chained 45s relogin timeout on the affected member, every run, forever.

Currently quarantined on prod:
- **PKWR41Q** (Nic Stenssen, rondo_club_id=437) — Sportlink endpoint hangs; reported upstream 2026-05-29.

Manage via `tools/player-history-quarantine.js`. **Always run as the `rondo-sync` user on prod** so the SQLite write is owned correctly:

```bash
# List currently quarantined
ssh srv1.rondo 'cd /srv/rondo-sync && sudo -u rondo-sync -H node tools/player-history-quarantine.js list'

# Add a quarantine (reason is required and stored verbatim — be specific)
ssh srv1.rondo 'cd /srv/rondo-sync && sudo -u rondo-sync -H node tools/player-history-quarantine.js add <KNVB_ID> "<reason>"'

# Lift the quarantine — do this once Sportlink confirms the fix
ssh srv1.rondo 'cd /srv/rondo-sync && sudo -u rondo-sync -H node tools/player-history-quarantine.js remove PKWR41Q'
```

The data lives in the `player_history_skip_reason` column on `rondo_club_members`. `--force` on the pipeline does NOT lift quarantine — that's an explicit human action only.

After lifting: the next player-history run will fully re-fetch the member (their `last_player_history_team_signature` is still NULL) and backfill the missing work-history rows.

### `upsertMembers(db, members)` reads `member.data` (object), NOT `member.data_json` (string)

The function takes the prepared native field blob as an OBJECT in the `data` field and computes `data_json` + `source_hash` internally. Passing `data_json: JSON.stringify(prepared.data)` silently leaves `member.data` undefined, so it defaults to `{}` and the row gets written with literal `"{}"` as data_json. The change detector then sees Rondo Club's real native field differ from the empty stored mirror and re-flags every field as a "change" every cycle — the reverse-sync loop we kept hitting.

Caller shape:
```js
upsertMembers(db, [{
  knvb_id: '...',
  email: prepared.email,
  data: prepared.data,                  // ← object, not the string version
  person_image_date: prepared.person_image_date
}]);
```

**Diagnosing "the sync re-syncs hundreds of members and runs for an hour" — rollover vs. a real churn loop.** Before assuming a hash bug, check the *eligible-pending* count right after a run completes: rows where the hash mismatches AND the row is actually syncable (`data_json != '{}'` — the vast majority of `rondo_club_members` rows are `'{}'` former-member sentinels that never sync, so an unfiltered mismatch count is meaningless and will look huge).

```bash
ssh srv1.rondo 'cd /srv/rondo-sync && sudo -u rondo-sync -H node -e "
  const { openDb } = require(\"./lib/rondo-club-db\");
  const db = openDb();
  const c = db.prepare(\"SELECT COUNT(*) c FROM rondo_club_members WHERE (last_synced_hash IS NULL OR last_synced_hash != source_hash) AND data_json != char(123)||char(125)\").get().c;
  console.log(\"eligible pending:\", c); db.close();"'
```

If eligible-pending is **0** after the run, the detector converged — the large batch was legitimate (e.g. the **July 1 season rollover**: memberships expire/renew, team assignments + age categories move club-wide, so hundreds of members genuinely change at once; a single day of admin edits also spikes it). A real churn loop would still be non-zero and would NOT settle on the next run — the giveaway is a spike that clears to 0 changes on subsequent runs (as the 2026-06-29 15:00 spike did across all of 06-30). Long duration on those days is throughput, not a bug: the forward sync does a sequential GET-then-PUT per member through Cloudflare (~8s each), so ~750 members ≈ ~100 min. Only chase a volatile-field hash bug if eligible-pending stays non-zero across consecutive runs with no real Sportlink change.

**Team work-history indexes are hints, not identities.** The `work_history` native field repeater is shared by team, player-history, and commissie syncs, so another pipeline can insert rows and shift every later array index. Team cleanup must verify `rondo_club_work_history_id` against the expected Rondo team ID and fall back to finding the current row by team ID. Player-history must reconcile a newly ended Sportlink relation with an existing current row; an append-only merge recreates the stale-role bug by adding an ended duplicate while leaving the old row current. Disappearance-only team changes also need explicit set comparison because they create no new source row/hash mismatch.

**Run player-history immediately after team work-history.** Sportlink's fast team-roster response contains the member, team, and role but not `RelationStart` or `RelationEnd`. The member-details memberships response contains those dates. Both the `teams` and `all` pipelines must therefore run `submit-rondo-club-player-history.js` directly after the quick work-history step. Signature skipping keeps this detail pass limited to changed team memberships; the monthly standalone run remains a safety net.

**An empty Sportlink `RelationEnd` does not imply a current role.** Normalize team memberships with `lib/team-membership-periods.js` before mapping work history. For a recognized, closed `SeasonDescription`, use June 30 of the ending year as the fallback (Europe/Amsterdam). Preserve explicit end dates, unknown or contradictory periods, and current-season copies of the same team/role/start date. Multiple historical copies use the most recent season. Keep this inference separate from actual source dates.

**Player-history eligibility is source-based.** Use `getPlayerHistoryMembers()` rather than the shared all-tracked lookup. Former/obsolete empty-payload markers and retired identities must remain available for mapping recovery, but must never trigger a source history fetch or a role audit against their active survivor. Keep quarantine and signature fields in the eligible query; `--force` only bypasses signatures, not identity eligibility.

**Player-history text must match WordPress storage normalization.** Collapse source team-name whitespace before matching and writing external-team rows. Otherwise a double space in Sportlink becomes a single space on save, and each forced history pass appends the same role again. Preserve exact team IDs, roles and dates.

## Parent slot labels

Build parent-sync and label-backfill mappings with `getParentSyncMembers()`, not
`getAllTrackedMembers()`. Retired identities may still appear in a current source
snapshot and point to deleted or merged people. Exclude them from relationships
and observations while retaining their tracking tombstones for recovery.

The people import publishes complete parent-slot observations from the same dated source snapshot, even for unchanged parents. The admin-only Rondo observation endpoint resolves existing parent links; it never completes pending/error callbacks or writes contact data. Always use the snapshot timestamp, and skip partial or duplicate source records. `tools/sync-parent-slot-labels.js` previews coverage by default; `--apply` backfills labels only, and `--knvb-id` limits it to one child. Run it only on production as `rondo-sync`.

## Laposta request pacing and retries

After successful all-list submission, `sync-stale-laposta-identities.js` reconciles
old child identities left behind at parent addresses. A unique, complete source
snapshot less than one hour old, an active correct child destination, and an
active correct mailbox-owner identity are mandatory. Re-read source and remote
identities before each unsubscribe, journal intentional removals, and verify even
uncertain writes without replaying them. Preserve unknown/manual entries, current
shared primary/alternate addresses, and opt-outs. The maintenance CLI previews by
default and accepts `--email` for a single-mailbox repair; only `--apply` writes.
Obsolete child identities are unsubscribed to preserve delivery history.
Use --birthdays-only to restrict cleanup to inherited dates on duplicate parent
entries. This only clears geboortedatum when the named child, exact birthdate,
parent address, unique member owner and correct active adult entry agree.
Verify the entry remains active and the date is blank after every correction.

Use `lib/laposta-client.js` for every Laposta call. Its shared per-process
queue in `lib/laposta-rate-limit.js` spaces request starts by 2.5 seconds and
retries only explicit HTTP 429 responses (maximum three retries). Honor
`Retry-After`, including on exhaustion for queued calls; never clamp a long
provider cooldown into an early retry. Cooldowns over 60 seconds fail without
sending another request, and each HTTP attempt has a 45-second deadline.
Do not retry uncertain network/server failures for writes. Keep original
errors/details for existing sync reporting and preserve upsert opt-out and
notification suppression. Caller waits remain compatible with client pacing.

## Documentation Maintenance

srv1 backup tooling lives in `ops/backups/`. The mini owns the encrypted restic
repository and pulls exports through a forced, read-only SSH command. Never copy
live SQLite files without their online backup API or treat an untested SQL export
as a verified restore. Follow the recovery runbook before restoring any live data.
`rondo-prod-db-backup.timer` adds hourly local production database snapshots with
seven-day retention. Keep its MySQL exporter shared with the off-server export;
verify and publish a new snapshot before pruning any older backups.

Former-member Laposta cleanup refreshes expired active and inactive Sportlink
snapshots once after a successful long submission, using the shared session.
Keep the one-hour age/completeness checks before planning, after remote reads,
and before every unsubscribe. Failed refreshes must block cleanup, and the new
active snapshot must protect addresses of members who became active meanwhile.

After functional changes, update:
- `README.md` - User-facing docs
- `CLAUDE.md` - This file (AI assistant context)

The developer docs site is maintained by a separate daily automation in `~/Code/rondo/developer/`, following that repository's `AGENTS.md`. It reviews the previous 24 hours of changes across the Rondo repositories and updates the relevant docs, including newly added systems. Do not update the developer docs site as part of each code change unless the user explicitly asks for it.

## Tech Stack

Node.js 18+, Playwright (Chromium), better-sqlite3, otplib (TOTP), lettermint, dotenv (env loading).


## Laposta volunteer counters

`lib/volunteer-obligation-sync.js` maps current-season Rondo obligation units to
three numeric fields: `vrijwilligersplicht` is the sum of active `required_count`
values (never `remaining`), `vrijwilligersingepland` sums `pending_count`, and
`vrijwilligersafgerond` sums `completed_count`. The latter includes Rondo's
cancellation credits. Family counts are shared and personal plus family units are
combined using the existing Rondo attribution. All-exempt/non-applicable people
retain requirement `-1`; units still retain any progress. People outside all units
get zero progress. Missing or invalid source counts omit all three fields from
Laposta updates, preserving the last known values. All four configured lists must
have these numeric fields; keep them off public subscription forms. Preserve
subscription state and notification suppression during updates.

## Performance monitoring

RunTracker reports privacy-filtered timings per run and step to GlitchTip, with
aggregate counts only. Set `GLITCHTIP_PERFORMANCE=false` to disable these timings
without changing error reporting. See `ops/glitchtip/README.md` for retention,
sampling, and verification across Club, Sync and the website.


Sportlink login verifies the authenticated dashboard before persisting a session.
A redirect to Club alone is insufficient: its `ClubAuthorizations` API can reject
a newly issued session after successful two-factor authentication. Persistent
HTTP 401 responses are reported explicitly; an initial 401 followed by a successful
SPA token refresh remains recoverable. Do not log tokens or authentication URLs
with query parameters while diagnosing this failure.

Direct Sportlink `user/ClubAuthorizations` requests require the `Generic` tenant;
member/team requests use the selected authorization's union. Read the current
access token when sending each attempt so a 401 refresh cannot resend the old
token. Keep token exchange and refresh on the injected transport for testing.
