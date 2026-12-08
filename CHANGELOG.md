# Changelog

## Unreleased

## 0.4.8

- Check for stable updates at startup and periodically. Show Update next to Downloads and install only after the user selects it.
- Add a website context menu with editing commands, safe link and image address actions, and the native Windows emoji picker.
- Remember approved microphone and camera permissions for the current app session, separately by login profile and website origin.
- Recover the website view with Reload or Home if its renderer stops, and show a retry prompt when either action stalls.

## 0.3.8

- Bound individual Electron integration scenarios so an unresponsive application call fails with evidence rather than stalling the release job.

## 0.3.7

- Bound failure diagnostics and cleanup in Electron integration tests so a failed test cannot hold a release job until its overall timeout.
- Record window and page identities when the closed-window cleanup check fails, and exercise stalled diagnostic and shutdown paths with isolated processes.

## 0.3.6

- Check and download updates from public GitHub Releases without GitHub sign-in or an access token. Older clients require a one-time manual installation to obtain this change.
- Update Electron to block compromised eMudhra intermediates in Chromium and Node.js networking.

## 0.3.5

- Make the startup recovery integration test select the intended application window when remote views are exposed to the test framework out of order.
- Run the scheduled weekly compatibility and release checks.

## 0.3.4

- Show a connecting state for the initial website navigation and offer a retry when the request stalls before the page opens.
- Add a website zoom slider in Settings, with saved preferences shared across windows.
- Replace the application icon and add dark and light variants that follow the selected theme while the app is running.
- Exercise stalled startup recovery and theme-specific icons in the Electron integration checks.
- Include the current version's changelog entry in published release notes.

## 0.2.4

- Recheck active file downloads after saving session data, deferring an update restart if a new transfer has started.
- Invalidate pending update installation attempts after provider errors so late completions or failures cannot install or interfere with a retry.
- Preserve unfinished downloads as interrupted history after an abrupt application exit.
- Clear stale update-access status when credentials are removed without a fallback.
- Avoid false development-startup failures when the OS chooses a DevTools port blocked by the Fetch API.
- Run the Windows upgrade installation check once per release in a separate job parallel to the platform builds, while retaining it as a required publication gate and removing its duplicate from ordinary CI.

## 0.2.3

- Keep ChatGPT/Codex app selection independent per window while retaining shared sign-in, including preference broadcasts, focus changes and page reloads.
- Number application windows in creation order, with the same number in the native title and a red-to-violet rainbow badge at the start of the navigation bar. Closed windows do not renumber remaining windows; numbering restarts when the app fully exits.
- Keep the observed Google sign-in bridge at exact HTTPS `accounts.youtube.com` inside the initiating login session, preventing an unintended system-browser handoff after phone verification.
- Add opt-in, per-window sign-in diagnostics with bounded origin-only reports and an isolated diagnostic launch mode.
- Use a transparent double-window app icon with white strokes, a dark outline and a subtle shadow for light and dark backgrounds.

## 0.2.2

- Add a compact window-layout menu next to Downloads, with fill, half-screen and quarter-screen positions plus restore.
- Arrange only the current window within its display's usable work area, keeping ChatGPT and other windows intact.
- Preserve smaller snapped-window sizes without invalidating stored profiles or settings.
- Show the installed version in the native title bar, for example `ChattyDock v0.2.2 — Personal`.
- Set explicit Windows taskbar identity, relaunch command and icon, with separate development/test identities.
- Bundle the Windows ICO resource used by pinned taskbar entries.
- Record Google consent HTTP 400 as deferred issue AUTH-001; Google authentication is not fixed in this release.

## 0.2.1

- Refresh the toolbar, downloads, profile management and settings in light and dark themes.
- Add a themed profile dropdown with keyboard navigation and direct access to profile management.
- Replace website navigation with a single close control while app panels are open.
- Use smaller, lighter toolbar text while retaining per-window chat font detection.
- Add a compact About page with the installed version, update status, release notes and project links.
- Show bounded, plain-text update release metadata and the last successful update check.
- Keep the download save-location switch responsive while settings are saved.
- Replace the application icon with a monochrome double-window design.

Windows packages are unsigned. macOS packages are ad-hoc signed and not notarized; automatic installation on macOS still requires a future Developer ID signed release. Private releases require GitHub access.
