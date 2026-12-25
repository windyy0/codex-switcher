# Changelog

This document records the user-facing changes in Codex Switcher. Work in progress is kept in the “Unreleased” section and moved into the matching version section when a release is prepared.

The Chinese version is maintained in [CHANGELOG.md](./CHANGELOG.md); both files must contain matching release versions.

## [Unreleased]

## [0.110.6] - 2026-12-26

### Fixed

- Fixed subscription expiry showing too late for some personal ChatGPT accounts. Codex Switcher now prefers the personal subscription end time even when the account IDs match and checks the active account’s subscription again at startup.
- Fixed a brief flash in the top-left corner of the screen on Windows startup. The main window now restores its saved position and size before appearing. The floating widget, its controls, and the taskbar widget also appear after positioning.

## [0.110.5] - 2026-11-03

### Added

- The Windows floating widget can show either a countdown or the exact reset time. Both modes identify the quota window and switch to the weekly reset when the weekly quota is exhausted or the primary reset time is unavailable.

### Improved

- The Windows taskbar widget adjusts its width to fit its content, reducing empty space after short account names and reset times. The existing width presets now set the maximum width.

### Fixed

- Switching between Accounts and Settings now scrolls to the top of the destination page.

## [0.110.4] - 2026-10-13

### Fixed

- Fixed graceful close bringing Codex to the foreground without exiting when it was only running in the Windows tray. Codex now restores its own main window before running its normal quit flow; the window may briefly appear during closing.

## [0.110.3] - 2026-10-04

### Added

- Added a theme mode setting with System, Light, and Dark options. System mode now follows the operating system appearance immediately.

### Fixed

- Fixed the Windows taskbar widget sometimes ignoring double-clicks after the main window was minimized or the app had been running for a long time; double-click actions now restore the main window or toggle the floating widget on the main thread.

## [0.110.2] - 2026-10-01

### Fixed

- Fixed Windows graceful close missing Codex after it moved to the tray with its desktop window hidden; hidden desktop windows are now detected and sent through the application-level quit flow.

## [0.110.1] - 2026-09-27

### Fixed

- Fixed some OAuth accounts using the default Personal workspace's expiry instead of the personal subscription expiry; personal subscription metadata is now preferred when the account identities differ.

## [0.110.0] - 2026-09-25

### Fixed

- Fixed normal close hiding only the session window while leaving the Codex tray process running on Windows; it now invokes Codex's application-level quit flow.

## [0.109.0] - 2026-09-23

### Added

- Account switching can gracefully close Codex, optionally force-close it, and reopen the desktop windows closed for the switch.
- ChatGPT subscription metadata is refreshed periodically in the background so expiration details do not remain stale indefinitely.

### Fixed

- In API mode, the Windows taskbar widget shows only “API mode” and the current account instead of inapplicable quota and reset details. Its weekly-exhaustion reset display now uses the same threshold as automatic warm-up.
- Updated the automatic warm-up model to GPT-6 Luna.
- Fixed clipping of the Codex close-behavior dropdown and removed redundant subscription-metadata text from the account list.
- Removed sensitive response details from usage and warm-up logs; missing metadata fields no longer overwrite existing account information.

## [0.108.3] - 2026-09-17

### Added

- Added a Windows taskbar setting for showing reset timing as either a countdown or an exact reset time. Exact mode shows the local time for the 5-hour window, a date for weekly resets more than one day away, and a time when less than one day remains. The taskbar now falls back to the weekly reset when the weekly limit is exhausted or 5-hour reset data is unavailable.

## [0.108.2] - 2026-08-31

### Fixed

- Fixed Refresh all or per-account usage refresh spinning indefinitely after a network interruption. ChatGPT usage, account-statistics, and reset-credit requests now have explicit connection and request timeouts; the UI recovers from stalled backend calls, and overlapping manual and scheduled refreshes are coalesced instead of accumulating in a queue.

## [0.108.1] - 2026-08-30

### Fixed

- Fixed active-account credential synchronization allowing a stale subscription expiry from an ID token to overwrite the newer date saved from the live accounts endpoint; ID-token expiry claims are now only a fallback when local metadata is missing.
- Fixed Refresh all swallowing subscription-metadata failures; remaining accounts and usage still finish updating before the partial failure is reported.

## [0.108.0] - 2026-08-29

### Improved

- Unified the clock tooltip styling with separate sections for full local, OpenAI, and UTC date and time, including UTC offsets for the local and OpenAI time zones.

### Fixed

- Hardened account switching: save the latest tokens using the actual account ID in auth.json and check both ID and access tokens before switching in. Independent refreshes, including Slim imports, respect running Codex desktop, CLI, and IDE sessions. Cross-CODEX_HOME switches are rejected, and crash recovery preserves newer live credentials. If a refresh response lacks a usable ID token, retain its rotated refresh token and stop the switch instead of restoring stale credentials.
- Fixed all Windows tray menu actions becoming unresponsive after extended uptime. Quota refreshes now reuse native menu items instead of exhausting the 16-bit Windows command ID range, with regression coverage for 10,000 refreshes and native menu events.

## [0.107.11] - 2026-08-26

### Improved

- Reordered usage limits in the account list so the 5-hour limit now appears above the weekly limit.

## [0.107.10] - 2026-08-25

### Improved

- Simplified the Settings → Updates card by removing the decorative icon before the update details, and added clearer hover, pressed, and keyboard-focus feedback to the Update now button.

## [0.107.9] - 2026-08-25

### Fixed

- Fixed the main-window close button doing nothing on Windows in 0.107.8 because direct window hiding lacked permission; the button now uses the backend window lifecycle command, with a visibility regression test.

## [0.107.8] - 2026-08-25

### Fixed

- Fixed the Windows taskbar icon's right-click Open and Quit commands becoming unresponsive after the main window was closed; close no longer re-enters the native callback synchronously, single-instance commands are deferred to the main event loop, and Open recreates a missing main window.

## [0.107.7] - 2026-08-24

### Improved

- Settings → Updates now displays the current Codex Switcher version in a clearer compact status card.

## [0.107.6] - 2026-08-24

### Fixed

- Fixed the Quit command in the Windows taskbar right-click menu not taking effect.
- Fixed manual refresh briefly or persistently showing “Reauthorize” after Codex automatically rotates the current account token. Switcher now synchronizes the active `auth.json` and continues validating usage status during refresh-all.

## [0.107.5] - 2026-08-22

### Added

- Added manual reset-credit information to list view, showing the available count and nearest expiry before subscription expiry; hover or keyboard focus reveals per-credit details.

### Improved

- Moved reset credits to a shared per-account cache with in-flight request deduplication, so switching between list and card layouts no longer refetches them; single-account and global refreshes now update reset credits too.
- Rebalanced list-row spacing across account identity, usage, reset credits, subscription expiry, and actions, with consistent hover styling for reset and subscription information.

## [0.107.4] - 2026-08-21

### Improved

- Updated automatic warm-up to use `gpt-5.6-luna` and changed the minimal warm-up prompt to `Thanks`, matching the upstream warm-up strategy.

## [0.107.3] - 2026-08-10

### Fixed

- Fixed the title-bar clock labeling UTC as OpenAI time; it now shows the time at OpenAI's San Francisco headquarters and automatically follows daylight saving time.
- Restored standard Windows tray behavior: closing the main window from the title bar or taskbar now hides it, while only “Quit Codex Switcher” in the tray menu exits the app.

## [0.107.2] - 2026-08-10

### Fixed

- Fixed Windows taskbar account names not using middle ellipsis when the widget overlaps an adjacent component such as TrafficMonitor.
- Fixed release builds on Windows hiding to the tray instead of exiting when users close the window from the title bar or taskbar.

## [0.107.1] - 2026-08-01

### Added

- Added a “Record deactivation email” action to ChatGPT account details. Users can paste an OpenAI deactivation notice without starting reauthorization; Codex Switcher verifies the account email and persists the notice date as structured diagnostic data.

### Improved

- Reauthorization now matches the add-account login flow: after generating a login link, users can choose “Copy” or “Open” instead of the browser opening automatically, with explicit feedback when copying fails and clear email-recognition results.
- The Codex process indicator in the upper-left is now gray when no process is running and green when processes are detected; the “Open Codex” button is now blue.
- Disabled accounts continue to show explicit deactivation diagnostics, email source, and deactivation date so the recorded information can be reviewed or updated later.

## [0.107.0] - 2026-07-29

### Added

- Added account health diagnostics that distinguish expired authorization, account deactivation, workspace deactivation, request limits, and transient failures from explicit usage, account-check, token-refresh, and login responses, while retaining sanitized error codes, provider messages, timestamps, and recent diagnostic history.
- ChatGPT accounts with expired authorization can now be reauthorized in place; successful authorization updates the existing credentials after identity verification, without creating a duplicate account or changing the active account when the target is inactive.
- When the authorization page does not return to Codex Switcher, users can confirm the common deleted-or-deactivated message with one click or paste the full page error for strict recognition; reporting immediately stops the wait and records that the signal was confirmed from the authorization page.

### Improved

- Added direct “Reauthorize,” “Recheck status,” and “View diagnostics” entry points to account rows, and aligned expired-authorization and manually disabled statuses in the same list column.
- Accounts with expired authorization or an explicit deactivation signal are excluded from automatic switching, bulk usage polling, and automatic warm-up; manual status checks can still use the existing credentials to detect recovery.
- Account deletion now uses a confirmation dialog and clearly reports success, failure, and the failure reason.

### Fixed

- Fixed ChatGPT sign-in being unable to update an existing Codex Switcher account after its credentials expired, while importing the same account again only reported that it already existed.
- Fixed Codex Switcher having no way to stop waiting or record the real deactivation signal when OpenAI keeps `account_deactivated` and similar authentication errors on a provider page without an OAuth callback.

## [0.106.5] - 2026-07-29

### Added

- Reset-credit badges can now expand to show each available credit, its name, and its expiry time in local time, sorted by the nearest expiry.

### Improved

- Improved Windows taskbar account-name rendering while keeping the “Account:” prefix; long names now use smart middle ellipsis, show the full name on hover, and reserve safe spacing to prevent overlap.

### Fixed

- ChatGPT usage, account-check, and warm-up requests now use browser-like request headers to reduce Cloudflare 403 blocks.

## [0.106.4] - 2026-07-26

### Fixed

- Fixed Windows in-app updates falling back to MSI and recreating a deleted desktop shortcut; updates now consistently use the NSIS installer.
- Fixed the “Minimize” tooltip appearing after restoring the main window from the taskbar when the pointer is not over the button.

## [0.106.3] - 2026-07-26

### Improved

- Free account quotas now use the 30-day window returned by the API and display as “Monthly Limit”; Plus accounts continue to display “Weekly Limit”.
- Unified quota-period labels across the main page, floating widget, Windows taskbar, and tray; Free accounts no longer show a misleading weekly quota when none is returned.
- Expiry and reset-credit timestamps now show minute precision when they are in the red warning state, while other states retain the existing date-only display.
- Updated the GitHub Actions checkout, setup-node, and pnpm versions, and migrated the Node version used by workflow project scripts and builds to Node 24.

### Fixed

- Fixed expired subscriptions continuing to display Plus and leaving stale quota values in the Windows taskbar.

## [0.106.2] - 2026-07-26

### Fixed

- Fixed a startup race that could leave the language selector on “System Default” after the saved language was loaded asynchronously.

## [0.106.1] - 2026-07-26

### Added

- Added an optional dual-zone clock that shows local time and OpenAI/UTC time, date, and weekday in the title bar.

### Improved

- Centered the dual-zone clock in the title bar, limited the display to minutes, and collapsed it on narrow windows.

### Fixed

- Fixed Windows installs and silent updates recreating a desktop shortcut after the user removed it.

## [0.106.0] - 2026-07-23

### Added

- Update prompts now show the highlights for the new version and link to the complete release history.
- Release notes now support Chinese and English; English environments show English highlights and open the English changelog.

### Improved

- Unified the app and taskbar tray icons; clicking the tray icon now opens the main window directly.
- Reworked the tray context menu to group the current account, quick actions, and display components.
- Switched to native Windows process detection and track only actual Codex desktop processes, reducing blocking checks before switching.
- Strengthened the release tooling with strict version, bilingual changelog, signature, and cross-platform updater validation.

### Fixed

- Fixed account switching hanging when Windows process detection accumulated stale work.
- Fixed multiple checkmarks appearing in the tray menu after cancelling an account switch.
- Fixed inconsistent or duplicated state when multiple tray account switch requests were sent in quick succession.
- Fixed stale process status remaining after a failed check and missing feedback when refreshing one account failed.

## [0.105.0] - 2026-07-23

### Added

- Added list and card layouts for the main account page.
- Added persistence for the main window size, position, and maximized state.

### Improved

- Reorganized the title bar, account actions, and layout toggle.
- Merged account details into the card layout to reduce extra navigation.
- Improved account filters and wording for subscription expiry and API accounts.
