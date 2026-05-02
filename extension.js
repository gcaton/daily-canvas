// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Shell-process entry point. Runs in the same JS context as gnome-shell, so
// every async resource registered in enable() (timers, Soup session,
// Cancellable, panel indicator) MUST be torn down in disable() — leaks here
// keep code running after the extension is disabled and get the extension
// flagged in review. State that needs to outlive a session is persisted via
// GSettings; nothing else crosses the boundary to prefs.js.

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

const BING_HOST = 'https://www.bing.com';
const BING_API = `${BING_HOST}/HPImageArchive.aspx?format=js&idx=0`;
const RESOLUTION_SUFFIXES = {
    'UHD': '_UHD.jpg',
    '1920x1200': '_1920x1200.jpg',
    '1920x1080': '_1920x1080.jpg',
    '1366x768': '_1366x768.jpg',
    '1280x720': '_1280x720.jpg',
    '1024x768': '_1024x768.jpg',
};
// Bing serves these thumbnails at 4:3 (320x240). Render dimensions must keep
// the same aspect or thumbnails appear stretched.
const THUMB_SUFFIX = '_320x240.jpg';
const THUMB_WIDTH = 160;
const THUMB_HEIGHT = 120;
const ARCHIVE_COLUMNS = 4;
const ARCHIVE_GRID_SPACING = 6;
// Title/copyright labels are pinned to the archive-grid width so a long title
// doesn't push the menu wider than the thumbnail strip below it.
const INFO_MAX_WIDTH = ARCHIVE_COLUMNS * THUMB_WIDTH + (ARCHIVE_COLUMNS - 1) * ARCHIVE_GRID_SPACING;
const CHECK_INTERVAL_SECONDS = 60 * 60;
const FIRST_REFRESH_DELAY_SECONDS = 5;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) GNOME-Shell BingWallpaper/1.0';

// Reference hues for GNOME's named accents (no `slate` here — it's the
// fallback for desaturated images, not a hue).
const ACCENTS = [
    {name: 'red', hue: 0},
    {name: 'orange', hue: 25},
    {name: 'yellow', hue: 55},
    {name: 'green', hue: 130},
    {name: 'teal', hue: 180},
    {name: 'blue', hue: 215},
    {name: 'purple', hue: 280},
    {name: 'pink', hue: 330},
];
// 96x96 is enough samples (~9k pixels) to be stable while keeping the
// per-pixel JS loop under a few ms. GdkPixbuf does the downscale in C.
const ACCENT_SAMPLE_SIZE = 96;

// Vote per-pixel for the closest named accent, weighted by saturation, after
// discarding pixels that would dominate the histogram without being
// representative — pure black/white skies, neutral greys, and washed-out
// pastels. If too few "colourful" pixels remain, the image is effectively
// monochrome and we return `slate`.
function _pickAccent(path) {
    let pixbuf;
    try {
        pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, ACCENT_SAMPLE_SIZE, ACCENT_SAMPLE_SIZE, true);
    } catch (e) {
        logError(e, '[bing-wallpaper] could not load image for accent extraction');
        return null;
    }
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const w = pixbuf.get_width();
    const h = pixbuf.get_height();
    const channels = pixbuf.get_n_channels();

    const buckets = new Array(ACCENTS.length).fill(0);
    let saturatedSamples = 0;
    let totalSamples = 0;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * stride + x * channels;
            const r = pixels[i] / 255;
            const g = pixels[i + 1] / 255;
            const b = pixels[i + 2] / 255;
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const l = (max + min) / 2;
            const d = max - min;
            totalSamples++;

            // Drop near-black/near-white (clouds, shadows) and near-grey
            // pixels — their hue is ill-defined and noisy.
            if (l < 0.12 || l > 0.92) continue;
            if (d < 0.12) continue;
            const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (s < 0.22) continue;

            let hue;
            if (max === r) hue = ((g - b) / d) % 6;
            else if (max === g) hue = (b - r) / d + 2;
            else hue = (r - g) / d + 4;
            hue *= 60;
            if (hue < 0) hue += 360;

            let bestIdx = 0;
            let bestDist = Infinity;
            for (let j = 0; j < ACCENTS.length; j++) {
                let dist = Math.abs(hue - ACCENTS[j].hue);
                if (dist > 180) dist = 360 - dist;
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIdx = j;
                }
            }
            buckets[bestIdx] += s;
            saturatedSamples++;
        }
    }

    // <4% colourful pixels means the image is effectively monochrome — any
    // accent we picked from such a small sample would be noise.
    if (totalSamples === 0 || saturatedSamples / totalSamples < 0.04)
        return 'slate';

    let bestIdx = 0;
    let bestVal = -1;
    for (let i = 0; i < ACCENTS.length; i++) {
        if (buckets[i] > bestVal) {
            bestVal = buckets[i];
            bestIdx = i;
        }
    }
    return ACCENTS[bestIdx].name;
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, _('Bing Wallpaper'));
        this._extension = extension;

        const iconFile = Gio.File.new_for_path(`${extension.path}/icons/bing-wallpaper-symbolic.svg`);
        this.add_child(new St.Icon({
            gicon: new Gio.FileIcon({file: iconFile}),
            style_class: 'system-status-icon',
        }));

        this._titleItem = new PopupMenu.PopupMenuItem(_('No wallpaper yet'), {reactive: false});
        this._titleItem.label.set_x_expand(true);
        this._titleItem.label.set_width(INFO_MAX_WIDTH);
        this._titleItem.label.clutter_text.set_line_wrap(true);
        this.menu.addMenuItem(this._titleItem);

        this._copyrightItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._copyrightItem.label.set_x_expand(true);
        this._copyrightItem.label.set_width(INFO_MAX_WIDTH);
        this._copyrightItem.label.clutter_text.set_line_wrap(true);
        this._copyrightItem.label.add_style_class_name('dim-label');
        this.menu.addMenuItem(this._copyrightItem);

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._statusItem.label.add_style_class_name('dim-label');
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._pinSwitch = new PopupMenu.PopupSwitchMenuItem(_('Pin current image'), false);
        this._pinSwitch.connect('toggled', (_item, state) => this._extension.setPinned(state));
        this.menu.addMenuItem(this._pinSwitch);

        const refresh = new PopupMenu.PopupMenuItem(_('Refresh now'));
        refresh.connect('activate', () => this._extension.refresh(true));
        this.menu.addMenuItem(refresh);

        const openImage = new PopupMenu.PopupMenuItem(_('Open current image'));
        openImage.connect('activate', () => this._extension.openCurrentImage());
        this.menu.addMenuItem(openImage);

        const openInfo = new PopupMenu.PopupMenuItem(_('Open Bing info page'));
        openInfo.connect('activate', () => this._extension.openCopyrightLink());
        this.menu.addMenuItem(openInfo);

        this._archiveSection = new PopupMenu.PopupSubMenuMenuItem(_('Archive'));
        this.menu.addMenuItem(this._archiveSection);
        this._archiveEmpty = new PopupMenu.PopupMenuItem(_('No archive yet'), {reactive: false});
        this._archiveEmpty.label.add_style_class_name('dim-label');
        this._archiveSection.menu.addMenuItem(this._archiveEmpty);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const prefs = new PopupMenu.PopupMenuItem(_('Preferences'));
        prefs.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefs);
    }

    setBusy(busy) {
        this._statusItem.label.text = busy ? _('Updating…') : '';
    }

    setMetadata({title, copyright, date}) {
        this._titleItem.label.text = title || _('Bing Image of the Day');
        this._copyrightItem.label.text = copyright || '';
        const base = date ? _('Last update: %s').format(date) : '';
        const pinned = this._pinSwitch?.state ? _('Pinned') : '';
        this._statusItem.label.text = [base, pinned].filter(s => s).join(' · ');
    }

    setPinned(pinned) {
        if (this._pinSwitch.state !== pinned)
            this._pinSwitch.setToggleState(pinned);
    }

    setArchive(entries, onActivate) {
        this._archiveSection.menu.removeAll();
        if (!entries?.length) {
            const empty = new PopupMenu.PopupMenuItem(_('No archive yet'), {reactive: false});
            empty.label.add_style_class_name('dim-label');
            this._archiveSection.menu.addMenuItem(empty);
            return;
        }

        const container = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const grid = new St.BoxLayout({vertical: true, x_expand: true});
        grid.style = `spacing: ${ARCHIVE_GRID_SPACING}px;`;
        container.add_child(grid);
        this._archiveSection.menu.addMenuItem(container);

        let row;
        entries.forEach((entry, i) => {
            if (i % ARCHIVE_COLUMNS === 0) {
                row = new St.BoxLayout({vertical: false});
                row.style = `spacing: ${ARCHIVE_GRID_SPACING}px;`;
                grid.add_child(row);
            }

            const button = new St.Button({
                style_class: 'button',
                style: 'padding: 0; border-radius: 4px;',
                x_expand: false,
                can_focus: true,
            });
            const tooltip = entry.startdate
                ? `${entry.startdate.slice(0, 4)}-${entry.startdate.slice(4, 6)}-${entry.startdate.slice(6, 8)} — ${entry.title || ''}`.trim()
                : (entry.title || '');
            if (tooltip)
                button.set_accessible_name(tooltip);

            const thumb = new St.Bin({
                width: THUMB_WIDTH,
                height: THUMB_HEIGHT,
                style: 'border-radius: 4px; background-color: rgba(255,255,255,0.06);',
            });
            if (entry.thumbPath && GLib.file_test(entry.thumbPath, GLib.FileTest.EXISTS)) {
                thumb.set_child(new St.Icon({
                    gicon: new Gio.FileIcon({file: Gio.File.new_for_path(entry.thumbPath)}),
                    icon_size: THUMB_WIDTH,
                    width: THUMB_WIDTH,
                    height: THUMB_HEIGHT,
                    style: 'border-radius: 4px;',
                }));
            } else {
                thumb.set_child(new St.Icon({
                    icon_name: 'image-loading-symbolic',
                    icon_size: 24,
                    style_class: 'dim-label',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            button.set_child(thumb);
            button.connect('clicked', () => {
                onActivate(entry);
                this.menu.close();
            });
            row.add_child(button);
        });
    }
});

export default class BingWallpaperExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._session = new Soup.Session({user_agent: USER_AGENT, timeout: 30});
        this._cancellable = new Gio.Cancellable();

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._restoreIndicatorState();

        const firstRun = !this._settings.get_string('last-image-path');
        const delay = firstRun ? 1 : FIRST_REFRESH_DELAY_SECONDS;
        this._initialTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delay, () => {
            this._initialTimeoutId = null;
            this.refresh(false);
            return GLib.SOURCE_REMOVE;
        });

        this._tickTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CHECK_INTERVAL_SECONDS, () => {
            this.refresh(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Order matters: cancel the Cancellable so any pending Soup callback
    // bails out, then abort() the session to stop new requests, then drop
    // the indicator. Failing to do all four leaks shell-side state.
    disable() {
        if (this._initialTimeoutId) {
            GLib.source_remove(this._initialTimeoutId);
            this._initialTimeoutId = null;
        }
        if (this._tickTimeoutId) {
            GLib.source_remove(this._tickTimeoutId);
            this._tickTimeoutId = null;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }

    _restoreIndicatorState() {
        this._indicator.setPinned(this._settings.get_boolean('pinned'));
        const date = this._settings.get_string('last-update-date');
        this._indicator.setMetadata({
            title: this._settings.get_string('last-image-title'),
            copyright: this._settings.get_string('last-image-copyright'),
            date: date ? this._formatDate(date) : '',
        });
        try {
            const cached = JSON.parse(this._settings.get_string('archive-cache'));
            this._indicator.setArchive(cached, entry => this._applyArchiveEntry(entry));
        } catch (_e) {
            // ignore malformed cache
        }
    }

    setPinned(pinned) {
        this._settings.set_boolean('pinned', pinned);
        this._indicator?.setMetadata({
            title: this._settings.get_string('last-image-title'),
            copyright: this._settings.get_string('last-image-copyright'),
            date: this._formatDate(this._settings.get_string('last-update-date')),
        });
        if (!pinned)
            this.refresh(true);
    }

    _formatDate(yyyymmdd) {
        if (!yyyymmdd || yyyymmdd.length !== 8)
            return yyyymmdd || '';
        return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
    }

    _resolveMarket() {
        const configured = this._settings.get_string('market');
        if (configured && configured !== 'auto')
            return configured;

        for (const lang of GLib.get_language_names()) {
            if (!lang || lang === 'C' || lang === 'POSIX')
                continue;
            const base = lang.split('.')[0];
            if (base.includes('_')) {
                const [language, region] = base.split('_');
                return `${language}-${region}`;
            }
        }
        return 'en-US';
    }

    _resolveDownloadDir() {
        const configured = this._settings.get_string('download-folder');
        if (configured)
            return configured;
        return GLib.build_filenamev([GLib.get_user_data_dir(), 'backgrounds', 'bing-wallpaper']);
    }

    // `force` skips the "already-have-today's-image" short-circuit. Used by
    // the menu's "Refresh now" item and after un-pinning. The _busy flag
    // serializes with _applyArchiveEntry so two concurrent runs can't
    // race on Soup writes or wallpaper application.
    async refresh(force) {
        if (this._busy)
            return;
        this._busy = true;
        this._indicator?.setBusy(true);

        try {
            const today = this._todayString();
            const haveCurrent = this._settings.get_string('last-update-date') === today
                && GLib.file_test(this._settings.get_string('last-image-path'), GLib.FileTest.EXISTS);

            const market = this._resolveMarket();
            const archiveDays = this._settings.get_int('archive-days');
            const images = await this._fetchMetadata(market, archiveDays);
            if (!images.length)
                return;

            const dir = this._resolveDownloadDir();
            GLib.mkdir_with_parents(dir, 0o755);

            const thumbDir = GLib.build_filenamev([dir, 'thumbs']);
            GLib.mkdir_with_parents(thumbDir, 0o755);

            const cache = [];
            for (const img of images) {
                const url = this._buildImageUrl(img);
                const thumbUrl = this._buildThumbUrl(img);
                const path = GLib.build_filenamev([dir, this._safeFilename(img, url)]);
                const thumbPath = GLib.build_filenamev([thumbDir, this._safeFilename(img, thumbUrl)]);
                cache.push({
                    startdate: img.startdate,
                    title: img.title,
                    copyright: img.copyright,
                    copyrightlink: img.copyrightlink,
                    url,
                    path,
                    thumbUrl,
                    thumbPath,
                });
            }

            // Download missing thumbs in parallel. allSettled (not all) so a
            // single bad URL doesn't kill the rest of the archive.
            await Promise.allSettled(cache.map(entry => {
                if (GLib.file_test(entry.thumbPath, GLib.FileTest.EXISTS))
                    return Promise.resolve();
                return this._downloadImage(entry.thumbUrl, entry.thumbPath).catch(e => {
                    log(`[bing-wallpaper] thumb download failed for ${entry.thumbUrl}: ${e.message}`);
                });
            }));

            this._settings.set_string('archive-cache', JSON.stringify(cache));

            const pinned = this._settings.get_boolean('pinned');
            const today_meta = cache[0];
            if (!pinned && (force || !haveCurrent)) {
                if (!GLib.file_test(today_meta.path, GLib.FileTest.EXISTS))
                    await this._downloadImage(today_meta.url, today_meta.path);
                this._applyWallpaper(today_meta.path);
                this._settings.set_string('last-update-date', today_meta.startdate || today);
                this._settings.set_string('last-image-path', today_meta.path);
                this._settings.set_string('last-image-title', today_meta.title || '');
                this._settings.set_string('last-image-copyright', today_meta.copyright || '');
                this._settings.set_string('last-image-copyright-link', today_meta.copyrightlink || '');
            }

            const display_meta = pinned
                ? {
                    title: this._settings.get_string('last-image-title') || today_meta.title,
                    copyright: this._settings.get_string('last-image-copyright') || today_meta.copyright,
                    date: this._formatDate(this._settings.get_string('last-update-date') || today_meta.startdate || today),
                }
                : {
                    title: today_meta.title,
                    copyright: today_meta.copyright,
                    date: this._formatDate(today_meta.startdate || today),
                };
            this._indicator?.setMetadata(display_meta);
            this._indicator?.setArchive(cache, entry => this._applyArchiveEntry(entry));
        } catch (e) {
            logError(e, '[bing-wallpaper] refresh failed');
            Main.notifyError(_('Bing Wallpaper'), e.message ?? String(e));
        } finally {
            this._busy = false;
            this._indicator?.setBusy(false);
        }
    }

    async _applyArchiveEntry(entry) {
        if (this._busy)
            return;
        this._busy = true;
        this._indicator?.setBusy(true);
        try {
            if (!GLib.file_test(entry.path, GLib.FileTest.EXISTS)) {
                const dir = GLib.path_get_dirname(entry.path);
                GLib.mkdir_with_parents(dir, 0o755);
                await this._downloadImage(entry.url, entry.path);
            }
            this._applyWallpaper(entry.path);
            this._settings.set_string('last-image-path', entry.path);
            this._settings.set_string('last-image-title', entry.title || '');
            this._settings.set_string('last-image-copyright', entry.copyright || '');
            this._settings.set_string('last-image-copyright-link', entry.copyrightlink || '');
            this._indicator?.setMetadata({
                title: entry.title,
                copyright: entry.copyright,
                date: this._formatDate(entry.startdate),
            });
        } catch (e) {
            logError(e, '[bing-wallpaper] archive apply failed');
            Main.notifyError(_('Bing Wallpaper'), e.message ?? String(e));
        } finally {
            this._busy = false;
            this._indicator?.setBusy(false);
        }
    }

    _todayString() {
        return GLib.DateTime.new_now_local().format('%Y%m%d');
    }

    _buildImageUrl(meta) {
        const suffix = RESOLUTION_SUFFIXES[this._settings.get_string('resolution')] ?? RESOLUTION_SUFFIXES['UHD'];
        const base = meta.urlbase ?? '';
        if (base)
            return `${BING_HOST}${base}${suffix}`;
        return meta.url?.startsWith('http') ? meta.url : `${BING_HOST}${meta.url}`;
    }

    _buildThumbUrl(meta) {
        const base = meta.urlbase ?? '';
        if (base)
            return `${BING_HOST}${base}${THUMB_SUFFIX}`;
        return meta.url?.startsWith('http') ? meta.url : `${BING_HOST}${meta.url}`;
    }

    // Bing controls the URL we derive these names from, so sanitize before
    // touching the filesystem — never trust upstream input as a path.
    _safeFilename(meta, url) {
        const date = meta.startdate || this._todayString();
        const tail = url.split('/').pop().split('?')[0];
        const sanitized = tail.replace(/[^a-zA-Z0-9._-]+/g, '_');
        return `${date}_${sanitized}`;
    }

    // Bing's HPImageArchive caps `n` at 8; values above that are silently
    // truncated. Clamp to keep the request honest.
    _fetchMetadata(market, count) {
        const n = Math.max(1, Math.min(8, count | 0 || 1));
        const url = `${BING_API}&n=${n}&mkt=${encodeURIComponent(market)}`;
        return new Promise((resolve, reject) => {
            const message = Soup.Message.new('GET', url);
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (message.get_status() !== Soup.Status.OK) {
                        reject(new Error(`Bing API HTTP ${message.get_status()}`));
                        return;
                    }
                    const decoder = new TextDecoder('utf-8');
                    const payload = JSON.parse(decoder.decode(bytes.get_data()));
                    resolve(payload?.images ?? []);
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _downloadImage(url, path) {
        return new Promise((resolve, reject) => {
            const message = Soup.Message.new('GET', url);
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (message.get_status() !== Soup.Status.OK) {
                        reject(new Error(`Image download HTTP ${message.get_status()}`));
                        return;
                    }
                    const file = Gio.File.new_for_path(path);
                    const stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                    stream.write_bytes(bytes, null);
                    stream.close(null);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _applyWallpaper(path) {
        const uri = Gio.File.new_for_path(path).get_uri();
        // Construct a fresh Gio.Settings — `this._settings` points at this
        // extension's own schema, not org.gnome.desktop.background. They're
        // independent objects.
        const bg = new Gio.Settings({schema: 'org.gnome.desktop.background'});
        bg.set_string('picture-uri', uri);
        if (this._settings.get_boolean('set-dark-wallpaper'))
            bg.set_string('picture-uri-dark', uri);
        if (bg.get_string('picture-options') === 'none')
            bg.set_string('picture-options', 'zoom');

        if (this._settings.get_boolean('set-lock-screen')) {
            try {
                const screensaver = new Gio.Settings({schema: 'org.gnome.desktop.screensaver'});
                screensaver.set_string('picture-uri', uri);
                screensaver.set_string('picture-options', 'zoom');
            } catch (e) {
                logError(e, '[bing-wallpaper] could not update lock screen');
            }
        }

        if (this._settings.get_boolean('set-accent-color'))
            this._applyAccentColor(path);
    }

    _applyAccentColor(path) {
        try {
            const accent = _pickAccent(path);
            if (!accent)
                return;
            const iface = new Gio.Settings({schema: 'org.gnome.desktop.interface'});
            // accent-color landed in GNOME 47. Guard so older shells that
            // happen to load this extension don't throw on set_string.
            const keys = iface.list_keys();
            if (!keys.includes('accent-color')) {
                log('[bing-wallpaper] accent-color key not present on this GNOME version, skipping');
                return;
            }
            iface.set_string('accent-color', accent);
            log(`[bing-wallpaper] set accent-color to ${accent}`);
        } catch (e) {
            logError(e, '[bing-wallpaper] accent-color update failed');
        }
    }

    openCurrentImage() {
        const path = this._settings.get_string('last-image-path');
        if (!path)
            return;
        const file = Gio.File.new_for_path(path);
        try {
            Gio.AppInfo.launch_default_for_uri(file.get_uri(), null);
        } catch (e) {
            logError(e, '[bing-wallpaper] could not open image');
        }
    }

    openCopyrightLink() {
        const link = this._settings.get_string('last-image-copyright-link');
        if (!link)
            return;
        try {
            Gio.AppInfo.launch_default_for_uri(link, null);
        } catch (e) {
            logError(e, '[bing-wallpaper] could not open copyright link');
        }
    }
}
