# Bing Backdrop

A GNOME Shell extension that fetches the Bing image of the day for your locale and sets it as your desktop wallpaper. Recent images are kept in a local archive so you can switch between them, and the GNOME accent colour can be matched to the dominant hue of the current image.

- **UUID:** `bing-backdrop@gcaton.github.com`
- **Shell version:** 50

## Features

- Daily refresh of the Bing image of the day
- Configurable market (locale) and image resolution
- Optional dark-mode wallpaper and lock-screen sync
- Local archive of recent images (1–8 days, the limit Bing's API exposes)
- Panel indicator showing the current image's title, copyright, and a thumbnail strip of the archive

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
| `make pack` | Produce a `.shell-extension.zip` for distribution |

After editing `prefs.js`, just close and reopen the prefs window. After editing `extension.js` or the schema, run `just update`.

## Architecture

- **`extension.js`** — shell-process code. Owns the panel `Indicator`, refresh timers, a single `Soup.Session`, and a `Gio.Cancellable`. All resources are torn down in `disable()`.
- **`prefs.js`** — runs in a separate process (`gnome-shell-extension-prefs`). Communicates with the shell side **only** through GSettings keys.
- **`schemas/org.gnome.shell.extensions.bing-wallpaper.gschema.xml`** — the contract between the two. Holds both configuration (market, resolution, archive size, etc.) and persisted state (last update, archive cache JSON).

## License

See repository for details.
