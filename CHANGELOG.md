# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.2.1 — 2026-12-19

- Use DSH 0.3.0-rc.4's structured Session menu with a legacy slot fallback.
- Track the public `mainView` reference instead of private Workspace selection
  state, and stop queued navigation when the plugin unloads.

## 0.2.0 — 2026-12-14

### Added

- Inherit main-window DSH & plugin UI settings (`localStorage`, excluding
  `dsh.sessions.current`) when opening a new window: `lib/client.js` snapshots
  `localStorage` and sends it via `POST /api/multi-window.open` (with automatic
  `GET` fallback), `lib/index.js` writes `dsh-window-seed.json` into the
  window's profile, and `lib/window-preload.js` injects it synchronously before
  any page script executes.
- Persist and reuse window size (`width`, `height`) and `zoomFactor` across
  standalone windows via `window-state.json`.

### Fixed

- `ensureRuntime()` now verifies every Electron payload file (size and
  mtime/inode) rather than only `version`, preventing startup crashes after
  partial in-place DSH upgrades.

## 0.1.1 — 2026-12-14

### Fixed

- Compatible with DSH 0.3 (`0.3.0-rc.1`): resolve the authenticated Web URL via the
  `webserver/entry-url` Cordis event when `connection.authenticatedUrl` is absent,
  preserving backward compatibility with older DSH releases.
- `ensureRuntime()` now checks `DSH_NODE_EXECUTABLE` as a fallback when
  `process.execPath` is not an Electron binary, refreshes the cached Electron
  payload automatically when DSH upgrades Electron (falling back to a versioned
  runtime directory if an existing window holds a file lock), and keeps
  `resources/app/main.js` in sync on plugin upgrades.
- `ConnectionFetchRoute.fetch` handler now returns a `Promise<Response>` to match
  DSH 0.3's fetch route contract.
- Declared `@deepseek-ai/dsh-client-ui-slots` and `@deepseek-ai/dsh-client-ui-primitives`
  explicitly in `package.json` `dsh.client.inject`, added a fallback require for
  `@deepseek-ai/dsh-client-ui-primitives/client`, and guarded `uiWorkspace.selection`
  access in `lib/client.js`.

## 0.1.0 — 2026-11-07

### Added

- **Open in new window** entry in the Session context menu: one native Electron window
  per Session, loading the same DSH frontend with nothing trimmed.
- `GET /api/multi-window.open` raises a window and answers `{url, session, pid, focused}`.
  Choosing a Session whose window is still alive focuses that window instead of
  opening a second one.
- The window title follows the Session's `displayTitle` and is locked against
  later page-title changes.
- Windows stagger their positions automatically, derived from a hash of the
  session id, and are clamped to the screen.
- Window chrome — title bar, menu bar and background — follows DSH's own light/dark
  theme rather than the operating system's.
- One browser profile directory per window, so sign-in state, local storage and
  scroll position stay independent.
- The client anchors a new window to its Session with a bounded correction loop
  (300ms interval, 8s budget; stops after 3s of stability or on the first user
  gesture).
- Runtime bootstrap on first use: the Host's own Electron payload is hard-linked
  into the system temporary directory, falling back to copying where links are
  refused. No network access, no build step, and the package ships no binaries.
- Links opened inside a window are handed to the default system browser.
- `scripts/install.ps1` and `scripts/uninstall.ps1` with profile backup, a
  CLI-first install path and a `package.json` fallback.
- Documentation in Chinese and English.
