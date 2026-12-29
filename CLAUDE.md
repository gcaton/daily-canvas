# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

GNOME Shell extension (UUID `daily-canvas@gcaton.github.com`, targets `shell-version` 51) that rotates a daily wallpaper across one or more curated photo sources you enable: Bing image-of-the-day, NASA APOD, Unsplash, Pexels, Wikimedia Commons Picture of the Day, and a Local-folder source (random pick from a user-chosen directory). Pure GJS — no Node, no bundler, no test framework (`make smoke` is a self-contained shell script plus a driver extension).

## Commit conventions

This repo uses [Conventional Commits](https://www.conventionalcommits.org/). Commit subjects must be of the form `<type>(<optional scope>): <subject>`. Common types: `feat`, `fix`, `docs`, `refactor`, `chore`, `style`, `perf`, `test`, `build`, `ci`. Examples:

- `feat(prefs): add accent-color toggle`
- `fix(thumbs): correct 4:3 render aspect`
- `docs: add README`

## Common commands

All workflows go through the `Makefile`; `justfile` only wraps the install+toggle cycle.

- `make` / `make schemas` — compile `schemas/gschemas.compiled` from the gschema XML. Required after any schema change.
- `make install` — copy `metadata.json`, `extension.js`, `prefs.js`, `lib/*.js`, `sources/*.js`, icons, and compiled schemas to `~/.local/share/gnome-shell/extensions/$(UUID)/`.
- `make reinstall` — `uninstall` then `install`.
- `make enable` / `make disable` — toggle via `gnome-extensions`.
- `make logs` — tail `gnome-shell` from journalctl (use this to see `log()` / `logError()` output).
- `make smoke` — run `tests/smoke.sh`: installs into a throwaway home and drives the extension in a headless gnome-shell on a private bus. Needs no network and always loads fresh modules, so it sidesteps the Wayland reload caveat below. Run it after any change to shell-side code.
- `make pack` — produce a `.shell-extension.zip` for distribution.
- `just update` — `make install` then disable+enable the extension. **Use this on Wayland** instead of restarting the shell, since `Alt+F2` → `r` only works on X11.

After editing `prefs.js`, the running shell does not need a restart — just close and reopen the prefs window. After editing `extension.js`, a `lib/` or source module, or the schema, run `just update`.

**Reload caveat:** on Wayland, `gnome-extensions disable && enable` does *not* reliably re-import the ESM module — gnome-shell can keep the cached class and only re-call `enable()`. If your edits to `extension.js` don't appear to take effect (logs still match old code, new code paths silent), you need to log out and back in (or restart gnome-shell on X11). Verify a change is loaded by changing a log message and watching `make logs`; if the old message still appears, the module is stale.

## Architecture

Two GJS entry points loaded by GNOME Shell, a per-source provider directory, and a GSettings schema that is the single source of truth for configuration and persisted state.

### `extension.js` — shell-process code
- Default export `DailyCanvasExtension extends Extension` with `enable()` / `disable()` lifecycle. `enable()` constructs the `Indicator`, registers timers, and instantiates a single `Soup.Session` plus `Gio.Cancellable`. `disable()` **must** tear all of these down — leaking a timer or session keeps code running after the extension is disabled and will get the extension flagged.
- `refresh(force)` is source-agnostic: `_selectTodaySources` picks one enabled non-Bing source at random each day (persisted in `today-other-source`); Bing, when enabled, is also fetched for the archive, and is the wallpaper only when it is the sole source. Provider's `fetchAvailable` returns canonical `Entry` objects; `_matchesResolution` filters out portrait/under-spec entries; the archive cache is the union of recent fetches across all enabled sources, persisted as JSON in `archive-cache`.
- Wallpaper is applied by writing `picture-uri` (and optionally `picture-uri-dark`, `org.gnome.desktop.screensaver/picture-uri`) on a freshly constructed `Gio.Settings` — *not* on `this._settings`. The schema this extension owns and the desktop-background schema are different objects.
- HTTP uses `Soup.Session.send_and_read_async` wrapped in promises. The session and cancellable are passed into provider modules so `disable()` actually cancels in-flight requests.

### `lib/` — shell-side modules split out of the entry point
- `lib/indicator.js` exports `Indicator`, a `PanelMenu.Button` registered via `GObject.registerClass`. It owns no state beyond UI; the extension pushes data in via `setMetadata` / `setArchive` / `setBusy` / `setHero` / `setPinned`, and user actions are forwarded to the extension object passed to its constructor. It also exports `ARCHIVE_PER_SOURCE`, which caps both the grid width and `refresh()`'s per-source fetch.
- `lib/accent.js` exports `pickAccent(path, cancellable)` — dominant-hue extraction for the accent-colour sync. Imports no toolkit, so it stays safe for either process.
- `lib/files.js` — async file and image helpers. Use these rather than synchronous Gio/GdkPixbuf calls: shell-side code shares the compositor's thread. After awaiting, re-check the cancellable before touching `this`, since `disable()` may have run.

EGO review guidelines ask that the entry point stay small and that logic be split into modules; new shell-side subsystems belong here rather than in `extension.js`. **Any new file must be added to `make install` and `make pack` in the `Makefile`** — both copy an explicit list, so an unlisted module silently fails to import at enable time.

### `sources/` — one module per provider
Each provider exports `{id, name, requiresApiKey, attributionRequired, archiveSupported, fetchAvailable({apiKey, resolution, market, count, signal, session}) → Entry[]}`. Adding a source means adding a file here, registering it in `sources/index.js`, and adding its id to the `enabled-sources` enum semantics in `prefs.js`. Providers must never touch GSettings directly — `extension.js` injects everything they need.

### `prefs.js` — separate process
Runs in `gnome-shell-extension-prefs`, not the shell. It cannot import from `extension.js` and has no access to `Main`, `St`, `Clutter`, or any shell internals. Communication with the shell-side code is **only** through GSettings keys. UI uses `Adw.PreferencesPage` / `Adw.PreferencesGroup`. Most rows use `settings.bind(...)`; source toggles read/write `enabled-sources` (an `as`) by adding/removing their id.

### `schemas/org.gnome.shell.extensions.daily-canvas.gschema.xml`
The contract between `extension.js`, `prefs.js`, and the source modules. Keys split into two groups:
- **Configuration**: `enabled-sources` (as), `resolution` (enum), `bing-market`, `unsplash-api-key`, `pexels-api-key`, `nasa-api-key`, `local-folder`, `set-dark-wallpaper`, `set-lock-screen`, `set-accent-color`, `notify-on-new-image`, `download-folder`, `archive-days`.
- **Persisted state**: `last-update-date` (the applied image's own date, YYYYMMDD), `last-refresh-date` (local day a refresh last applied a wallpaper), `last-refresh-startdate`, `today-other-source`, `source-last-fetched`, `last-image-{source,source-id,path,title,attribution,attribution-link,license}`, `pinned`, `pinned-image-*` mirrors, `archive-cache` (JSON-encoded array of `Entry`), `cache-version`.

When adding a key: update the XML, run `make schemas`, then `just update`. The extension caches a `Gio.Settings` reference on enable, so a schema change without reinstall will read stale schema info.

## GJS gotchas specific to this codebase

- ES module syntax (`import ... from 'gi://...'`) is required — this is Shell 45+ style. Don't introduce CommonJS or `imports.gi.*` patterns.
- `log()` / `logError()` are globals; output goes to the journal, viewable via `make logs`.
- Filenames downloaded from any provider are sanitized through `_safeFilename` before being written; preserve that when adding new download paths to avoid path-injection from API responses. The filename includes the source id as a prefix so the disable-source purge can identify a file's origin from the path alone.
- Resolution filtering must be applied uniformly across sources; a provider that doesn't return intrinsic dimensions must verify them on download (via `imageDimensions` in `lib/files.js`) and reject post-hoc rather than skip the filter.
