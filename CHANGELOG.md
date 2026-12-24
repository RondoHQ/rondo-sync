# Changelog

## [0.21.14] - 2026-12-24

### Fixed

- Send the KNVB ID on Club photo deletion and require an explicit outcome. Missing routes and unconfirmed responses stay pending for retry.

## [0.21.13] - 2026-12-24

### Security

- Require the Club server address and API key for directory lookups, individual syncs and Twelve. Only trust the client address appended by the local nginx proxy.

## [0.21.12] - 2026-12-24

### Fixed

- Count reverse syncs in Dagoverzicht only after a Sportlink response. Keep all scheduled checks in the pipeline history.

## [0.21.11] - 2026-12-24

### Added

- Add Dagoverzicht to the authenticated dashboard with seven-day navigation, Sportlink login counts, sync results by pipeline and links to individual runs.

## [0.21.10] - 2026-12-24

### Fixed

- Recover repeated losses of club selection within one Sportlink session and wait for the authenticated page before reusing a browser.
- Report daily Sportlink sign-ins, failures, cache reuse, token refreshes and club selection separately with `npm run sportlink:logins` (Europe/Amsterdam).

## [0.21.9] - 2026-12-23

### Fixed

- Share Sportlink login and token renewal across concurrent requests and scheduled jobs. Restore a missing club selection before falling back to the browser. Reuse the people sync browser for onboarding and skip opening it for an empty inventory.

## [0.21.8] - 2026-12-23

### Fixed

- Clear a child's birthday from a duplicate Laposta parent entry when Sportlink and a second active entry confirm the parent's own date. Preserve subscriptions and verify each correction.

## [0.21.7] - 2026-12-21

### Fixed

- Recheck duplicate player roles and active text-only memberships against Sportlink even when the roster is unchanged. Keep one current entry per confirmed stint and reconcile earlier team labels with dated history.
- Match the team and role before using a cached row index. Stop the update if Rondo cannot return the existing history.

## [0.21.6] - 2026-12-21

### Fixed

- Use clubweb.sportlink.com for Sportlink login, session checks, API calls and browser navigation.

## [0.21.5] - 2026-12-13

### Fixed

- Functions checks rejected Sportlink IDs against the live active member list. Members who disappeared since the People import are skipped until the next import. Full downloads retain cached free fields and invoice data when a member request fails.

## [0.21.4] - 2026-12-13

### Fixed

- Add new Sponsit contacts before switching a sponsor's primary contact, avoiding duplicate primary errors. Count sponsors awaiting new contacts as updates in the preview.

## [0.21.3] - 2026-12-13

### Fixed

- Deduct the Twelve basket deposit once when split payments using the same method show independently rounded deposit shares. Keep exact reconciliation for daily revenue, products and baskets.
## [0.21.2] - 2026-11-26

### Fixed

- Skip Twelve MANUAL payment-detail rows with blank VAT fields, preserving validated revenue totals and allowing interrupted daily imports to catch up.

## [0.21.1] - 2026-11-10

### Fixed

- Reuse an existing active committee/function stint when sync tracking is missing or a successful WordPress write lost its response, preventing duplicate roles on retry.
- Resolve forced function updates by committee and role instead of trusting saved row positions; preserve row metadata and repair tracking after rows move or disappear.

## [0.21.0] - 2026-11-10

### Added

- Hourly local backups of the production WordPress database on srv1, with seven-day retention, atomic publication, and full compressed-dump verification.

## [0.20.0] - 2026-11-10

### Added

- Encrypted srv1 backups pulled by the mini, with consistent MySQL/SQLite exports, retention, integrity checks, restricted SSH access, and a recovery runbook.

## [0.19.2] - 2026-11-09

### Fixed

- Refresh expired Sportlink snapshots before former-member Laposta cleanup after a long submission, while retaining completeness, shared-address, and freshness checks before unsubscribing.

## [0.19.1] - 2026-11-09

### Changed

- Move the production hostname safeguard, dashboard service, and cron installer to the dedicated `rondo-sync` account at `/srv/rondo-sync` on srv1.

## [0.19.0] - 2026-10-30

### Added

- Authenticated read-only club-directory API for Rondo Club, backed by Sportlink ClubSearchList and ClubOfficials JSON. Supports nationwide club-name and city searches, verifies exact club identities, preserves function-specific contact rows, and reports incomplete source responses as errors.
- Reuse the existing Sportlink session to acquire request headers in memory, with one authentication retry, bounded concurrency, fixed upstream endpoints, and idle browser cleanup. No HTML data scraping or member imports.

## [0.18.3] - 2026-10-29

### Fixed

- Continue sync logging to disk after stdout or stderr disconnects with EPIPE, without suppressing other terminal errors or accumulating stream listeners.

## [0.18.2] - 2026-10-25

### Fixed

- Pace all Laposta requests across lists and steps, retry explicit HTTP 429 responses up to three times after the provider cooldown, and preserve errors when recovery fails. Ambiguous network failures and other HTTP errors are not replayed.

## [0.18.1] - 2026-10-15

### Fixed

- Persist GlitchTip performance spans in a dedicated cold-storage volume and include it in daily backups.

## [0.18.0] - 2026-10-15

### Added

- Privacy-filtered GlitchTip performance measurements with bounded data volume and an independent performance disable switch.

## [0.17.5] - 2026-10-15

### Fixed
- Separate GlitchTip sync errors by pipeline, step, and an allowlisted error code so unrelated failures no longer share one issue; keep raw messages and member data in private local logs.

## [0.17.4] - 2026-10-14

### Fixed
- Trust complete validated Sportlink responses when a stale logout notice remains visible; only renew sessions after an actual source read failure.
- Wait for the identity-provider redirect after OTP submission and observe token-refresh retries consistently across onboarding source endpoints.

## [0.17.3] - 2026-10-14

### Fixed
- Wait for Sportlink token-refresh responses when reading VOG data and retry onboarding source reads once, renewing an expired shared session before retrying.
- Preserve strict source validation and avoid nested retries for unavailable team panels; incomplete reads never become confirmed empty data.

## [0.17.2] - 2026-10-13

### Fixed
- Recover team-list and roster downloads from temporary Sportlink 401 responses and visible session-expiry screens, with one session reauthentication if the page does not recover.
- Preserve cached team members when any roster response fails or is incomplete.

## [0.17.1] - 2026-10-12

### Fixed
- Treat a completed partial sync as running for uptime checks; its individual errors remain visible in GlitchTip without declaring a service outage.

## [0.17.0] - 2026-10-12

### Added
- GlitchTip reporting for pipeline failures, partial runs, crashes and dashboard server errors; outgoing events exclude member data, request data and raw messages.
- Aggregate sync health endpoint using completed successful runs and editable schedules, including missed interval runs.
- Resource-limited GlitchTip deployment with 30-day retention, Lettermint alerts and daily local backups.

## [0.16.3] - 2026-10-08

### Fixed
- Keep member names and birthdays together in Laposta, with separate parent records across the existing four lists. Parent-only records do not inherit a child's birthdate or relation code.
- Reuse parents who already have a member record, preserve occupied legacy contact slots, and retain existing parent placements on later syncs.
- Respect existing opt-outs when adding parent records and stop preparation if the four lists cannot accommodate everyone.

## [0.16.2] - 2026-10-08

### Fixed
- Match photo-sync profile responses to the requested member and a successful GET, so failed responses during redirects or session recovery cannot hide the loaded profile.
- Retry a failed photo-profile read once before failing the job; uncertain uploads remain parked for review without automatic retries.

## [0.16.1] - 2026-10-08

### Fixed
- Allow Twelve run history and manual starts in the dashboard by sharing the pipeline registry with the overview.

## [0.16.0] - 2026-10-07

### Added
- Editable sync schedules under Beheer: daily times, weekdays, monthly dates, minute intervals, and enabling/disabling each automated pipeline.
- A minute dispatcher with persistent duplicate prevention and existing per-pipeline locking.

### Changed
- Use one persistent configuration for scheduled execution, dashboard predictions, and watchdog checks; disabled schedules skip automatic retries.
- Migrate existing cron timings without changing unrelated jobs; Twelve opening windows remain managed in Rondo Club.
- Prevent automatic page refresh while editing settings, and reject stale saves from another session.

## [0.15.2] - 2026-10-05

### Fixed
- Complete a missing required name in the retained Sportlink parent slot from one linked Rondo parent with the same email when replacing a duplicated email. Keep its email and phone unchanged, and reject ambiguous matches.

## [0.15.1] - 2026-10-05

### Fixed
- Allow a newly linked parent to replace the second Sportlink parent slot when both slots contain the same email address, preserving the first slot and existing identity matches.

## [0.15.0] - 2026-10-04

### Added
- Reconciled per-product cash and businessclub revenue for category exclusions. Mixed payments and discounts are allocated proportionally; deterministic rounding preserves the daily source totals.

## [0.14.4] - 2026-10-04

### Fixed
- Ignore Twelve's unknown-card-network placeholder in the secondary terminal breakdown, while retaining the reconciled payment totals.

## [0.14.3] - 2026-10-04

### Fixed
- Reconcile no-sale totals when terminal amounts include deposit, retaining original basket prices alongside the accounted consumption amount.

## [0.14.2] - 2026-10-04

### Fixed
- Allocate coin tender over exported product value when a terminal includes deposit in its transaction amount, matching Twelve's financial overview.

## [0.14.1] - 2026-10-04

### Fixed
- Resolve the previous Twelve opening-window run separately from the next run for dashboard overdue checks.

## [0.14.0] - 2026-10-04

### Added
- Club-specific Twelve sync windows from Rondo, including midnight closure and daylight-saving-safe scheduling.

### Changed
- Check the club schedule hourly without logging into Twelve outside its windows; dashboard next-run times and missed-run alerts use the same schedule.

## [0.13.4] - 2026-10-04

### Fixed
- Recognize Twelve's REPRINT card-terminal breakdown row without treating it as an additional revenue or VAT row.

## [0.13.3] - 2026-10-04

### Changed

- Read historical financial tables with at most four independent browser pages while keeping imports ordered and sequential; source failures stop further writes and drain pending reads.

## [0.13.2] - 2026-10-04

### Fixed

- Preserve product classifications by trimming export names like the former report parser.
- Avoid unnecessary date-filter changes and leave days without source rows absent instead of creating zero reports.

## [0.13.1] - 2026-10-04

### Fixed

- Anchor browser date selectors to January before changing years, preventing Twelve from moving the opposite boundary during a year transition.

## [0.13.0] - 2026-10-04

### Added

- Two-hour Twelve browser import with immutable CSV snapshots and daily financial tables, matching revenue and no-sale totals before idempotent Rondo writes.
- Current-day cutoff, provisional reports, historical replay, run tracking and watchdog coverage.

## [0.12.2] - 2026-10-04

### Fixed

- Set the Twelve end-date filter before the start date so its automatic range adjustment does not broaden historical download periods.

## [0.12.1] - 2026-10-04

### Fixed

- Reconcile Twelve tab settlements, reversed product rows, split payments, deposit-inclusive amounts, and repeated virtual discounts without double-counting revenue; round allocation fractions only after daily summation.
- Include partial no-sale payments with their category and amount while explicitly leaving their individual consumed products unknown.

## [0.12.0] - 2026-10-04

### Added

- Read-only Twelve browser downloader with bounded date ranges, private snapshots, checksums, screen/export row-count verification, and explicit incomplete-run detection.
- Offline comparison with existing PDF report totals and detailed no-sale transactions/products; preserves source discrepancies and leaves Rondo data, PDF imports, and schedules unchanged.

## [0.11.9] - 2026-10-04

### Fixed

- Normalize Sportlink team-name whitespace when matching and writing player history, preventing repeated imports from adding duplicate external-team rows after WordPress sanitization.

## [0.11.8] - 2026-10-04

### Fixed

- Exclude obsolete and retired source identities from player-history checks while preserving their tracking mappings, quarantine settings, and retry signatures.

## [0.11.7] - 2026-10-03

### Fixed

- Resolve merged person references before onboarding source checks, including unchanged and deferred Sportlink registrations.
- Preserve retired KNVB identities without observing or updating a survivor with another KNVB ID; keep these source checks incomplete without failing each People run.

## [0.11.6] - 2026-10-01

### Fixed

- Retry a temporarily missing player-history panel once after refreshing the Sportlink session, including the shared session in the full pipeline.
- Report Sportlink's explicit missing-person response without retrying authentication or treating it as an empty history.

## [0.11.5] - 2026-09-26

### Fixed

- Import the newest downloaded Sportlink photo when an older cached photo uses a different file format, for both scheduled and individual syncs.

## [0.11.4] - 2026-09-26

### Fixed

- Audit current Rondo team roles against Sportlink rosters during history sync, including members with an unchanged empty team signature or missing work-history tracking. Fetch authoritative history before correcting ended roles.
- Require verified Sportlink membership responses and report unmatched roles for review without inventing end dates or treating a failed page load as an empty history.

## [0.11.3] - 2026-09-23

### Fixed

- Keep same-named teams separate: use unique team IDs and member roster evidence instead of overwriting shared team names or codes.
- Preserve unmatched historical team IDs as external history instead of assigning them to a current namesake.

## [0.11.2] - 2026-09-19

### Fixed

- Preserve explicitly active Sportlink team roles without an end date when their season label refers to an earlier season, preventing current staff roles and guest-pass eligibility from disappearing.

## [0.11.1] - 2026-09-18

### Fixed

- Detect disappeared teams using the fresh Sportlink team snapshot, excluding stale cached rows.
- Preserve historical team names, roles and dates before moving missing teams to draft; verify both changes before removing their sync mapping.
- Keep untracked teams and teams with unended roles untouched, and skip cleanup after failed, malformed or empty downloads.

## [0.11.0] - 2026-09-18

### Added

- Automatically unsubscribe former members and their unused parent addresses from
  the member Laposta lists after a complete source refresh and successful submission.
- Protect shared addresses still used by active members or their parents, preserve
  opt-outs and sponsor subscriptions, and verify each removal with a separate read.
- Provide a production-only preview/apply cleanup tool using the same selection.
- Journal intentional removals so they do not create contact-check tasks.
