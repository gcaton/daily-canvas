# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

GNOME Shell extension (UUID `bing-backdrop@gcaton.github.com`, targets `shell-version` 50) that fetches the Bing image-of-the-day and sets it as the desktop wallpaper. Pure GJS — no Node, no bundler, no test framework.

## Commit conventions

This repo uses [Conventional Commits](https://www.conventionalcommits.org/). Commit subjects must be of the form `<type>(<optional scope>): <subject>`. Common types: `feat`, `fix`, `docs`, `refactor`, `chore`, `style`, `perf`, `test`, `build`, `ci`. Examples:

- `feat(prefs): add accent-color toggle`
- `fix(thumbs): correct 4:3 render aspect`
- `docs: add README`

## Common commands

All workflows go through the `Makefile`; `justfile` only wraps the install+toggle cycle.

- `make` / `make schemas` — compile `schemas/gschemas.compiled` from the gschema XML. Required after any schema change.
- `make install` — copy `metadata.json`, `extension.js`, `prefs.js`, icons, and compiled schemas to `~/.local/share/gnome-shell/extensions/$(UUID)/`.
- `make reinstall` — `uninstall` then `install`.
- `make enable` / `make disable` — toggle via `gnome-extensions`.
- `make logs` — tail `gnome-shell` from journalctl (use this to see `log()` / `logError()` output).
- `make pack` — produce a `.shell-extension.zip` for distribution.
- `just update` — `make install` then disable+enable the extension. **Use this on Wayland** instead of restarting the shell, since `Alt+F2` → `r` only works on X11.

After editing `prefs.js`, the running shell does not need a restart — just close and reopen the prefs window. After editing `extension.js` or the schema, run `just update`.

**Reload caveat:** on Wayland, `gnome-extensions disable && enable` does *not* reliably re-import the ESM module — gnome-shell can keep the cached class and only re-call `enable()`. If your edits to `extension.js` don't appear to take effect (logs still match old code, new code paths silent), you need to log out and back in (or restart gnome-shell on X11). Verify a change is loaded by changing a log message and watching `make logs`; if the old message still appears, the module is stale.

## Architecture

Two GJS entry points loaded by GNOME Shell, plus a GSettings schema that is the single source of truth for configuration and persisted state.

### `extension.js` — shell-process code
- Default export `BingWallpaperExtension extends Extension` with `enable()` / `disable()` lifecycle. `enable()` constructs the `Indicator`, registers two `GLib.timeout_add_seconds` timers (initial refresh + hourly tick), and instantiates a single `Soup.Session` plus `Gio.Cancellable`. `disable()` **must** tear all of these down — leaking a timer or session keeps code running after the extension is disabled and will get the extension flagged.
- `Indicator` is a `PanelMenu.Button` registered via `GObject.registerClass`. It owns no state beyond UI; the extension pushes data in via `setMetadata` / `setArchive` / `setBusy`.
- `refresh(force)` is the core flow: fetch metadata via Bing's `HPImageArchive.aspx`, build the per-image URL using `RESOLUTION_SUFFIXES[resolution]` against `urlbase`, download missing thumbnails in parallel (`Promise.allSettled`), persist `archive-cache` as JSON in GSettings, and only download + apply the full wallpaper when `force` is true or today's image is missing. A `_busy` flag serializes refresh and archive-apply to avoid concurrent Soup writes.
- Wallpaper is applied by writing `picture-uri` (and optionally `picture-uri-dark`, `org.gnome.desktop.screensaver/picture-uri`) on a freshly constructed `Gio.Settings` — *not* on `this._settings`. The schema this extension owns and the desktop-background schema are different objects.
- HTTP uses `Soup.Session.send_and_read_async` wrapped in promises. Pass `this._cancellable` so `disable()` actually cancels in-flight requests.

### `prefs.js` — separate process
Runs in `gnome-shell-extension-prefs`, not the shell. It cannot import from `extension.js` and has no access to `Main`, `St`, `Clutter`, or any shell internals. Communication with the shell-side code is **only** through GSettings keys. UI uses `Adw.PreferencesPage` / `Adw.PreferencesGroup`. Most rows use `settings.bind(...)` so changes propagate without manual handlers; the market and resolution combos enumerate value lists locally and write the string key on `notify::selected`.

### `schemas/org.gnome.shell.extensions.bing-wallpaper.gschema.xml`
The contract between `extension.js` and `prefs.js`. Keys split into two groups:
- **Configuration**: `market`, `resolution` (enum), `set-dark-wallpaper`, `set-lock-screen`, `download-folder`, `archive-days`.
- **Persisted state**: `last-update-date` (YYYYMMDD), `last-image-path`, `last-image-title`, `last-image-copyright`, `last-image-copyright-link`, `archive-cache` (JSON-encoded array).

When adding a key: update the XML, run `make schemas`, then `just update`. The extension caches a `Gio.Settings` reference on enable, so a schema change without reinstall will read stale schema info.

## GJS gotchas specific to this codebase

- ES module syntax (`import ... from 'gi://...'`) is required — this is Shell 45+ style. Don't introduce CommonJS or `imports.gi.*` patterns.
- `log()` / `logError()` are globals; output goes to the journal, viewable via `make logs`.
- Filenames downloaded from Bing are sanitized through `_safeFilename` before being written; preserve that when adding new download paths to avoid path-injection from API responses.
- `archive-days` is clamped to 1–8 because Bing's `HPImageArchive` API does not return more than 8 entries (`n=` is capped in `_fetchMetadata`).
