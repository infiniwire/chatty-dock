# Known issues

## UPD-004: public release checks require GitHub credentials

- Status: correction released in v0.3.6.
- Severity: 9/10. Automatic upgrades are unavailable to public users without a
  GitHub credential; manually downloading an installer remains possible.
- Reproduction: start an installed 0.3.5 client with no saved token, GitHub
  environment token or GitHub CLI login, then check for updates. The public
  repository is accessible anonymously, but the client displays a private
  repository access requirement and does not check the release feed.
- Root cause: both the runtime updater and package configuration selected an
  authenticated private GitHub provider. The fix selects the public provider,
  never reads update credentials, and removes the obsolete token controls.
- Verification: the public-feed regression failed before the change without
  credentials and with an unrelated environment token, then passed afterward.
  A real, unauthenticated GitHub release check and Windows packaged checks are
  recorded in the maintenance log. Installation from the GitHub-compatible
  test feed passed in release CI. Existing clients need one manual
  installation before they can use anonymous updates.

## SEC-001: Electron trusts compromised eMudhra intermediate certificates

- Severity: 8/10. Electron's advisory describes a possible server impersonation
  when an attacker has an affected certificate and can intercept the user's
  connection. ChattyDock routinely connects to online services and could expose
  sensitive session or page data under those conditions. The score reflects the
  high impact and specific attack prerequisites; no actual attack was observed.
- Evidence: the released app uses Electron 44.9.0, which falls in the affected
  range in [GHSA-jr5w-w6x2-84p9](https://github.com/electron/electron/security/advisories/GHSA-jr5w-w6x2-84p9).
  On 2026-11-24, `npm audit` identified the advisory before the upgrade. Note
  that Electron is a development dependency but supplies the shipped runtime;
  `npm audit --omit=dev` alone cannot assess this exposure.
- Root cause and mitigation: the shipped Chromium and Node.js TLS stacks lack
  the upstream block for the compromised intermediates. The maintenance fix
  updates Electron from 44.9.0 to 44.11.5, above the vendor's 44.9.1 fix.
  This mitigation was released in v0.3.6. No TLS verification is disabled or bypassed.
- Verification: the post-upgrade dependency audit no longer lists this
  advisory for Electron. Controlled application regression checks and packaged
  verification are recorded in the maintenance log. An actual intercepted TLS
  session using compromised certificates was not reproduced locally; the
  certificate mitigation itself is based on the upstream security advisory.

## START-001: a stalled initial website request leaves an empty surface

- Severity: 5/10. Affected windows can appear blank during an initial network stall, but the toolbar remains available and reloading can recover.
- Reproduction: start a window whose saved website location accepts a connection but never returns a response. Previously the local fixture kept the website area empty and did not provide a retry message. The user's intermittent black screen has a similar symptom, but its root cause has not been confirmed.
- Correction included in 0.3.4: show a local connecting state until the initial navigation commits, and offer retry after 20 seconds. Retry reloads the saved safe location when no website URL has committed. The timeout does not inspect page or account content.
- Regression: `npm run test:startup` initially failed because no Retry button appeared; after the correction it passed for source and packaged Windows builds. The synthetic timeout is shortened in isolated test mode. `artifacts/startup-recovery.png` captures the fixture's retry UI. Real user sessions and other possible causes of a black page remain unverified.

## START-002: website controls provide no recovery when a navigation stalls

- Status: recovery improvements released in v0.4.8. Severity: 6/10. Affected windows can lose access to the website while the toolbar remains visible. Reopening the application is a workaround.
- Report: switching away from ChattyDock and returning sometimes leaves the website black, with no visible response to Reload or Home. The cause of the original foreground-switch incident remains unconfirmed.
- Reproduction: load a fixture page and stall its next top-level request, then click Reload. The previous implementation waits indefinitely because the watchdog only covers the first navigation. A crashed or closed WebContents also needs to be handled independently of a stalled request.
- Correction: request a repaint on focus or restore, show a bounded connecting state for Reload and Home, and replace a failed website view on either action. Replacement keeps the login profile and leaves other windows alone. Active downloads block replacement while the original view remains alive.
- Verification: the added startup recovery check first failed because no Retry button appeared after a stalled reload. After the fix, it recovers through Home and covers both a forced renderer crash and a closed view, including isolated profile storage across recovery. Local evidence is under `artifacts/maintenance/webview-recovery-20261207`.

## UPD-002: a new file download can be interrupted by an update restart

- Status: correction included in 0.2.4.
- The updater previously checked for active transfers only before asynchronously flushing session data. A transfer starting during that flush could still be interrupted by installation.
- Installation now rechecks readiness after the flush, returns to the waiting state if needed, and commits application shutdown only after the final check. A later retry flushes data again before installing.

## UPD-003: a failed update attempt can finish after a newer retry

- Status: correction included in 0.2.4.
- An updater error could invalidate the current download while its session flush was still pending. The old completion could nevertheless install; an old rejection could also reset a newer retry to an error state.
- Each installation attempt now has an identity invalidated by errors. Stale completions and rejections cannot commit shutdown, install, or change a newer attempt's state. Four controlled-timing regression cases first failed against the previous implementation, covering both late outcomes and a transfer starting during the flush.

## DL-001: unfinished download history disappears after an abrupt exit

- Status: correction included in 0.2.4.
- Download history writes previously excluded active transfers, so their entries were absent after a crash. Bounded history now includes them; startup marks them interrupted and disables stale pause/resume actions. Downloaded files and completed history are retained.
- A persistence regression and a real Electron exit/restart scenario cover the correction. Interrupted transfers still require downloading again from the conversation; this does not add cross-restart resume support.

## UPD-001: update access still appears configured after removing credentials

- Status: correction included in 0.2.4.
- When a saved token was removed and no environment or GitHub CLI credential was available, the updater entered the access-required state but retained the previous credential-source label. Entering that state now clears the stale label.
- A lifecycle regression verifies that ordinary checking retains the configured source, while missing credentials clear it. No credentials or token values enter the state report.

## NAV-001: selecting Codex can change another window's page

- Status: targeted compatibility correction included in 0.2.3. Source and packaged Windows suites passed; a current real-site two-window check also passed.
- The user confirmed that an already-open sibling's actual page changes, rather than only sidebar highlighting. Live inspection did not consistently reproduce the transition because one sibling was blocked by a Sites terms modal; no terms were accepted automatically.
- Static website modules expose `codex_app_mode` as the ChatGPT/Codex surface preference and notify subscribers through `codex:preference-cookies`, with an additional focus-triggered re-read. Windows sharing a login profile share the underlying cookie store.
- The correction pins just that non-authentication preference to each window, preserves its choice on reload, and leaves shared login cookies, other preferences, BroadcastChannel and localStorage behavior intact.
- A loopback fixture models this cookie/broadcast/focus navigation. Unpinned control windows must first reproduce the cross-window page change. Patched windows must then remain on separate actual URLs, including server-rendered reloads, while a shared HttpOnly authentication fixture cookie continues to reach the server.
- Real-site check: two corrected packaged windows sharing the same diagnostic login profile were opened. Selecting Codex in window 1 left window 2 in ChatGPT; focusing and refreshing window 2 did not switch it to Codex, and returning focus to window 1 left Codex intact. No authentication prompts were automated. Only boolean outcomes are recorded in the local evidence; no conversation text or credentials are saved.
- This verifies the observed app-mode synchronization path on the current site, not every possible server-driven navigation or future upstream implementation.

## AUTH-001: Google consent opens in the system browser and returns HTTP 400

- Status: browser-dispatch cause confirmed from the user's redacted 0.2.2 trace. A targeted correction is included in 0.2.3; verification of a fresh real Google sign-in is pending.
- Reported against ChattyDock 0.2.1 while an older source development coordinator was still running.
- The user selected Google sign-in, was transferred to the system browser and reached `accounts.google.com/signin/oauth/legacy/consent`.
- Error: `400. That's an error. The server cannot process the request because it is malformed. It should not be retried.`
- A fresh, isolated, unauthenticated probe reached Google's identifier page inside the app without external-browser dispatch. This verifies only the initial redirect chain, not complete Google authentication.
- Confirmed routing defect: after Google's phone verification, a redirect from `accounts.google.com` to `accounts.youtube.com` was classified as external and handed to the system browser. This splits that navigation from the initiating Electron session. The reported browser-side HTTP 400 occurred after this handoff; the wrapper does not inspect Google's server-side rejection reason.
- The installed 0.2.2 reproduction reached Google's phone verification inside ChattyDock; after the user approved verification, the system browser opened automatically and displayed the same HTTP 400. Stale development-process behavior does not explain this reproduction.
- Correction: add only exact HTTPS `accounts.youtube.com` to the existing authentication-host allowlist. Normal YouTube/video hosts, lookalike domains, nonstandard ports and HTTP remain external. URL credentials remain blocked. The change preserves the existing session and navigation pipeline; it does not copy browser cookies or alter requests.
- The submitted trace later returns through `auth.openai.com` to `chatgpt.com`. Domain-only events do not prove account authentication succeeded and do not remove the need for a fresh manual check.
- Version 0.2.3 adds opt-in per-window domain tracing under Settings > Advanced > Diagnostics. Start recording, reproduce manually, then stop and copy the report. Reports contain origins, routing events/decisions, GET/POST/OTHER methods and numeric network errors only; no URL paths, query strings, fragments, cookies, credentials, page content or profile identifiers. Records stay in memory (up to 64) and clear on profile switch, window close or app exit. Nothing is uploaded automatically.
- Launching the application explicitly with `--diagnose-signin` starts tracing automatically in a separate diagnostic data directory and labels the native window title. This opt-in mode uses a separate application identity and disables automatic updates.
- Follow-up: in version 0.2.3 or later, manually complete a fresh Google login and verify that the account bridge stays embedded and the final authenticated ChatGPT session works. Keep external navigation restrictions and profile isolation intact.
- Local verification: 51 unit cases and 30 Windows Electron scenarios passed, including the same-profile account-bridge flow in both the main view and a popup. The corrected Windows package passed the full 30-scenario suite. Native Mac checks are a separate release gate; a fresh real provider login remains unverified.
- Do not store or replay the user's full authorization URL, cookies, query parameters, codes or tokens. Do not spoof the browser identity as a workaround.
