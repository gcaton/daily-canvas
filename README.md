# Daily Canvas

A GNOME Shell extension that gives you a fresh wallpaper every day, from photo sources you choose or a folder of your own images.

![The Daily Canvas panel menu, showing the current wallpaper, its credit, and recent images](docs/menu.jpg)

## Features

- **Daily wallpaper** from any mix of six sources
- **Recent images** in the panel menu: click one to apply it, right-click to pin it
- **Credit where it's due:** title, photographer and licence for each image, with a link to its page
- **Accent colour** matched to the wallpaper (optional)
- **Dark style and lock screen** kept in sync (optional)
- **Resolution filter** that skips images too small or the wrong shape for your screen
- **Save a copy** of any wallpaper to your Pictures folder

## Sources

| Source | API key | Notes |
|---|---|---|
| Bing image of the day | not needed | On by default; the image varies by region |
| Wikimedia Commons Picture of the Day | not needed | |
| NASA Astronomy Picture of the Day | optional | Heavily rate-limited without a [free key](https://api.nasa.gov) |
| Unsplash | required | [Get a free key](https://unsplash.com/developers) |
| Pexels | required | [Get a free key](https://www.pexels.com/api/) |
| Local folder | not needed | Random picks from a folder you choose |

Each day, one enabled source other than Bing is picked at random to supply the wallpaper. Bing's image is added to the menu too, and becomes the wallpaper when Bing is the only source enabled.

Turning a source off deletes the images downloaded from it. Your own files in a local folder are never changed or deleted.

<img src="docs/preferences.png" alt="The Sources page of the preferences window" width="520">

## Install

You need GNOME Shell 51, `git`, `make` and `glib-compile-schemas` (on Fedora: `sudo dnf install git make glib2-devel`).

```sh
git clone https://github.com/gcaton/daily-canvas.git
cd daily-canvas
make install
```

Log out and back in so GNOME finds the extension, then turn it on:

```sh
make enable
```

To update, run `git pull && make install`, then log out and back in. To remove it, run `make uninstall`.

## Privacy

Daily Canvas contacts only the sources you enable, and collects nothing. API keys are stored unencrypted in your GNOME settings, like other extension preferences. Images are saved in `~/.local/share/backgrounds/daily-canvas` unless you pick another folder.

## Development

| Command | Purpose |
|---|---|
| `make smoke` | Test the extension in an isolated headless GNOME Shell; your session is untouched |
| `make install` | Install for the current user |
| `make logs` | Follow GNOME Shell's log |
| `make pack` | Build a `.shell-extension.zip` |
| `just update` | Reinstall, then turn the extension off and on |

On Wayland, GNOME Shell may keep running the old code until you log out, even after `just update`. `make smoke` always tests the current code. Changes to `prefs.js` only need the preferences window reopened.

| Path | Contents |
|---|---|
| `extension.js` | Entry point: scheduling, downloads, applying wallpapers |
| `lib/` | Panel menu, accent-colour matching, async file helpers |
| `sources/` | One module per photo source |
| `prefs.js` | Preferences window, which runs in its own process |
| `schemas/` | Settings shared between the two |
| `tests/` | The smoke test |

## License

[GPL-2.0-or-later](LICENSE). Wallpapers belong to their photographers and publishers; check an image's licence before reusing it. Photos in the screenshots are credited in [docs/CREDITS.md](docs/CREDITS.md).
