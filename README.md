# Daily Canvas

A GNOME Shell extension that rotates a daily wallpaper across one or more curated photo sources you enable. Recent images from every enabled source are kept in a single local archive so you can switch between them, and the GNOME accent colour can be matched to the dominant hue of the current image.

- **UUID:** `daily-canvas@gcaton.github.com`
- **Shell version:** 51

## Sources

| Source | Needs API key? | Where to get one |
|---|---|---|
| Bing image of the day | no | — |
| NASA APOD | optional | <https://api.nasa.gov> (falls back to `DEMO_KEY`) |
| Unsplash | yes | <https://unsplash.com/developers> |
| Pexels | yes | <https://www.pexels.com/api/> |
| Wikimedia Commons Picture of the Day | no | — |

Toggle any combination on. Every day the rotation moves to the next enabled source. Disabling a source removes its previously-downloaded images from the archive (and from disk).

## Features

- Daily rotation across enabled sources (round-robin)
- Configurable image resolution, applied as a filter — entries that don't match are skipped
- Optional dark-mode wallpaper and lock-screen sync
- GNOME accent-colour matching from the dominant hue
- Pinning, "Skip to next image", and a per-source attribution link in the panel menu

## Install from source

```sh
make install   # copies files + compiled schemas to ~/.local/share/gnome-shell/extensions/
make enable
```

On Wayland, use `just update` after editing `extension.js` or the schema — it reinstalls and toggles the extension, since `Alt+F2` → `r` only works on X11.

## Development

All workflows go through the `Makefile`:

| Command | Purpose |
|---|---|
| `make` / `make schemas` | Compile `schemas/gschemas.compiled` (required after schema changes) |
| `make install` | Install to `~/.local/share/gnome-shell/extensions/$(UUID)/` |
| `make reinstall` | `uninstall` then `install` |
| `make enable` / `make disable` | Toggle via `gnome-extensions` |
| `make logs` | Tail `gnome-shell` from journalctl |
| `make smoke` | Exercise the extension in an isolated headless gnome-shell (your session is untouched) |
| `make pack` | Produce a `.shell-extension.zip` for distribution |

After editing `prefs.js`, just close and reopen the prefs window. After editing `extension.js`, a source module, or the schema, run `just update`.

## Architecture

- **`extension.js`** — shell-process code. Owns the panel `Indicator`, refresh timers, a single `Soup.Session`, and a `Gio.Cancellable`. All resources are torn down in `disable()`.
- **`sources/`** — one module per provider, each exporting a uniform `fetchAvailable()` interface. `extension.js` is source-agnostic; rotation walks `enabled-sources`.
- **`prefs.js`** — runs in a separate process (`gnome-shell-extension-prefs`). Communicates with the shell side **only** through GSettings keys.
- **`schemas/org.gnome.shell.extensions.daily-canvas.gschema.xml`** — the contract between the two. Holds configuration (enabled sources, resolution, API keys, etc.) and persisted state (last update, archive cache JSON, pinned image).

## License

See repository for details.
