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
import Pango from 'gi://Pango';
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
const FIRST_REFRESH_DELAY_SECONDS = 5;
// Bing rotates per market around local midnight; we sample a few times early
// in the day so the new image lands soon after publish without polling all
// day. Values are minutes-of-day (00:05, 03:00, 09:00 local).
const REFRESH_TIME_OFFSETS_MINUTES = [5, 180, 540];
// Floor on the scheduled delay — guards against same-second rescheduling if
// the clock jumps or our target lands exactly now.
const MIN_RESCHEDULE_SECONDS = 30;
// Soft cap on the wallpaper download dir. A UHD Bing image is ~10MB so the
// 8-entry archive sits around 80MB; 200MB leaves headroom for stray files
// (user-added, pre-prune residuals) without letting the dir grow unbounded.
const DISK_CACHE_BYTES = 200 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) GNOME-Shell BingWallpaper/1.0';

// Bing's HPImageArchive now returns the literal "Info" for every image's
// `title` field; the real caption sits in `copyright`, followed by an
// attribution in parentheses. Strip the trailing "(© Photographer/Agency)"
// credit and use that as the display title.
function _displayTitle(rawTitle, copyright) {
    if (rawTitle && rawTitle !== 'Info')
        return rawTitle;
    const stripped = (copyright || '').replace(/\s*\([^()]*©[^()]*\)\s*$/, '').trim();
    return stripped || rawTitle || '';
}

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
        this._configureWrappingLabel(this._titleItem.label);
        this.menu.addMenuItem(this._titleItem);

        this._copyrightItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._configureWrappingLabel(this._copyrightItem.label);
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

        const saveCopy = new PopupMenu.PopupMenuItem(_('Save copy to Pictures'));
        saveCopy.connect('activate', () => this._extension.saveCurrentImageToPictures());
        this.menu.addMenuItem(saveCopy);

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

    _configureWrappingLabel(label) {
        label.set_x_expand(true);
        label.set_width(INFO_MAX_WIDTH);
        const ct = label.clutter_text;
        ct.set_line_wrap(true);
        ct.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        ct.set_ellipsize(Pango.EllipsizeMode.NONE);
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

    setArchive(entries, onActivate, onActivateAndPin) {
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
                // Listen for primary AND secondary clicks; primary applies,
                // secondary applies + pins (decided in the clicked handler).
                button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            });
            const dateLabel = entry.startdate
                ? `${entry.startdate.slice(0, 4)}-${entry.startdate.slice(4, 6)}-${entry.startdate.slice(6, 8)}`
                : '';
            const tooltipBase = `${dateLabel} — ${entry.title || ''}`.replace(/^ — | — $/g, '').trim();
            const tooltip = tooltipBase
                ? `${tooltipBase} (${_('right-click to pin')})`
                : _('right-click to pin');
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
            button.connect('clicked', (_btn, mouseButton) => {
                // St.Button's `clicked` passes the mouse-button integer as
                // its second arg (1 = primary, 3 = secondary). Anything
                // other than secondary applies as before; secondary
                // applies + pins.
                if (mouseButton === Clutter.BUTTON_SECONDARY)
                    onActivateAndPin(entry);
                else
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

        this._scheduleNextTick();
        this._subscribeResumeSignal();
    }

    // Sweep download + thumbs dirs, removing files whose YYYYMMDD prefix is
    // older than the oldest entry currently cached. We deliberately:
    //   - skip files without a parseable YYYYMMDD_ prefix (likely user-added);
    //   - keep last-image-path even if older than the cutoff, so a pinned
    //     image isn't deleted out from under the live wallpaper;
    //   - silently ignore enumeration / unlink failures — best-effort cleanup.
    _pruneOldImages(dir, thumbDir, cache) {
        const dates = cache.map(e => e.startdate).filter(s => /^\d{8}$/.test(s));
        if (!dates.length)
            return;
        const cutoff = dates.reduce((a, b) => a < b ? a : b);
        const liveImage = this._settings.get_string('last-image-path');

        for (const target of [dir, thumbDir]) {
            let dirHandle;
            try {
                dirHandle = Gio.File.new_for_path(target).enumerate_children(
                    'standard::name,standard::type',
                    Gio.FileQueryInfoFlags.NONE,
                    null
                );
            } catch (_e) {
                continue;
            }
            try {
                let info;
                while ((info = dirHandle.next_file(null)) !== null) {
                    if (info.get_file_type() !== Gio.FileType.REGULAR)
                        continue;
                    const name = info.get_name();
                    const m = name.match(/^(\d{8})_/);
                    if (!m || m[1] >= cutoff)
                        continue;
                    const path = GLib.build_filenamev([target, name]);
                    if (path === liveImage)
                        continue;
                    try {
                        Gio.File.new_for_path(path).delete(null);
                    } catch (_e) {
                        // best-effort
                    }
                }
            } finally {
                dirHandle.close(null);
            }
        }
    }

    // Defense-in-depth on top of the date-window prune: enumerate files,
    // sum sizes, and if we're over the cap evict oldest-mtime first until
    // under. Skip live + pinned images so we never delete files referenced
    // by gsettings. Thumbs dir is excluded — entries are tiny and capping
    // them risks the archive grid showing placeholders.
    _enforceDiskCap(dir) {
        const liveImage = this._settings.get_string('last-image-path');
        const pinnedImage = this._settings.get_string('pinned-image-path');
        const protectedPaths = new Set([liveImage, pinnedImage].filter(p => p));

        const files = [];
        let total = 0;
        let dirHandle;
        try {
            dirHandle = Gio.File.new_for_path(dir).enumerate_children(
                'standard::name,standard::type,standard::size,time::modified',
                Gio.FileQueryInfoFlags.NONE,
                null
            );
        } catch (_e) {
            return;
        }
        try {
            let info;
            while ((info = dirHandle.next_file(null)) !== null) {
                if (info.get_file_type() !== Gio.FileType.REGULAR)
                    continue;
                const path = GLib.build_filenamev([dir, info.get_name()]);
                const size = info.get_size();
                const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
                total += size;
                files.push({path, size, mtime});
            }
        } finally {
            dirHandle.close(null);
        }

        if (total <= DISK_CACHE_BYTES)
            return;

        files.sort((a, b) => a.mtime - b.mtime);
        for (const f of files) {
            if (total <= DISK_CACHE_BYTES)
                break;
            if (protectedPaths.has(f.path))
                continue;
            try {
                Gio.File.new_for_path(f.path).delete(null);
                total -= f.size;
            } catch (_e) {
                // best-effort
            }
        }
    }

    _networkAvailable() {
        try {
            return Gio.NetworkMonitor.get_default().network_available;
        } catch (_e) {
            // If we can't query the monitor, assume online and let Soup
            // surface real failures.
            return true;
        }
    }

    // One-shot: when the network flips available, fire a refresh and drop
    // the listener. Idempotent — re-arming while already armed is a no-op.
    _armNetworkRetry() {
        if (this._networkSignalId)
            return;
        const monitor = Gio.NetworkMonitor.get_default();
        this._networkMonitor = monitor;
        this._networkSignalId = monitor.connect('network-changed', (_m, available) => {
            if (!available)
                return;
            monitor.disconnect(this._networkSignalId);
            this._networkSignalId = null;
            this._networkMonitor = null;
            this.refresh(false);
        });
    }

    // logind emits PrepareForSleep(true) just before suspend and (false) on
    // wake. We only act on the wake edge: the previous tick's clock-based
    // schedule may now be hours late, and the desktop's idea of "today" can
    // have moved. Subscribe on the system bus; tear down in disable().
    _subscribeResumeSignal() {
        try {
            this._loginProxy = Gio.DBusProxy.new_for_bus_sync(
                Gio.BusType.SYSTEM,
                Gio.DBusProxyFlags.NONE,
                null,
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                null
            );
            this._loginSignalId = this._loginProxy.connect('g-signal', (_proxy, _sender, signal, params) => {
                if (signal !== 'PrepareForSleep')
                    return;
                const [aboutToSleep] = params.deep_unpack();
                if (aboutToSleep)
                    return;
                // Cancel any pending timer so we don't double-fire if the
                // wake landed right before a scheduled tick.
                if (this._tickTimeoutId) {
                    GLib.source_remove(this._tickTimeoutId);
                    this._tickTimeoutId = null;
                }
                this.refresh(false);
                this._scheduleNextTick();
            });
        } catch (e) {
            logError(e, '[bing-wallpaper] could not subscribe to logind PrepareForSleep');
        }
    }

    // Self-rescheduling: each fire computes the delay to the next target.
    // GLib.timeout_add_seconds doesn't accept large delays gracefully on
    // some shells, but the worst case here is ~24h so we're safely inside
    // the 32-bit range.
    _scheduleNextTick() {
        const delay = this._secondsUntilNextRefresh();
        this._tickTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delay, () => {
            this._tickTimeoutId = null;
            this.refresh(false);
            this._scheduleNextTick();
            return GLib.SOURCE_REMOVE;
        });
    }

    _secondsUntilNextRefresh() {
        const now = GLib.DateTime.new_now_local();
        const nowMinutes = now.get_hour() * 60 + now.get_minute();
        const nowSeconds = now.get_second();

        for (const target of REFRESH_TIME_OFFSETS_MINUTES) {
            const delta = (target - nowMinutes) * 60 - nowSeconds;
            if (delta >= MIN_RESCHEDULE_SECONDS)
                return delta;
        }
        // All today's targets passed — schedule first target tomorrow.
        const firstTarget = REFRESH_TIME_OFFSETS_MINUTES[0];
        const minutesUntilMidnight = 24 * 60 - nowMinutes;
        return Math.max(MIN_RESCHEDULE_SECONDS, (minutesUntilMidnight + firstTarget) * 60 - nowSeconds);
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
        if (this._accentIdleId) {
            GLib.source_remove(this._accentIdleId);
            this._accentIdleId = null;
        }
        if (this._loginProxy && this._loginSignalId) {
            this._loginProxy.disconnect(this._loginSignalId);
            this._loginSignalId = null;
        }
        this._loginProxy = null;
        if (this._networkMonitor && this._networkSignalId) {
            this._networkMonitor.disconnect(this._networkSignalId);
            this._networkSignalId = null;
        }
        this._networkMonitor = null;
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
        this._indicator.setMetadata(this._currentDisplayMetadata());
        try {
            const cached = JSON.parse(this._settings.get_string('archive-cache'))
                .map(e => ({...e, title: _displayTitle(e.title, e.copyright)}));
            this._indicator.setArchive(
                cached,
                entry => this._applyArchiveEntry(entry),
                entry => this._applyArchiveEntryAndPin(entry));
        } catch (_e) {
            // ignore malformed cache
        }
    }

    // Toggle pin state. When pinning, snapshot the live image into the
    // dedicated pinned-* keys so the indicator can show "Pinned: <title>"
    // unambiguously and we have a stable record independent of the
    // last-image-* keys (which the daily refresh will overwrite even while
    // we're pinned, since it still updates the archive cache).
    setPinned(pinned) {
        this._settings.set_boolean('pinned', pinned);
        if (pinned)
            this._capturePinnedSnapshot();
        else
            this._clearPinnedSnapshot();
        this._indicator?.setMetadata(this._currentDisplayMetadata());
        if (!pinned)
            this.refresh(true);
    }

    _capturePinnedSnapshot() {
        this._settings.set_string('pinned-image-path', this._settings.get_string('last-image-path'));
        this._settings.set_string('pinned-image-title', this._settings.get_string('last-image-title'));
        this._settings.set_string('pinned-image-copyright', this._settings.get_string('last-image-copyright'));
        this._settings.set_string('pinned-image-copyright-link', this._settings.get_string('last-image-copyright-link'));
        this._settings.set_string('pinned-image-startdate', this._settings.get_string('last-update-date'));
    }

    _clearPinnedSnapshot() {
        for (const k of ['pinned-image-path', 'pinned-image-title', 'pinned-image-copyright', 'pinned-image-copyright-link', 'pinned-image-startdate'])
            this._settings.set_string(k, '');
    }

    // Single source of truth for what the indicator shows: when pinned, the
    // pinned snapshot wins; otherwise the live last-image-* values.
    _currentDisplayMetadata() {
        if (this._settings.get_boolean('pinned')) {
            const copyright = this._settings.get_string('pinned-image-copyright');
            return {
                title: _displayTitle(this._settings.get_string('pinned-image-title'), copyright),
                copyright,
                date: this._formatDate(this._settings.get_string('pinned-image-startdate')),
            };
        }
        const copyright = this._settings.get_string('last-image-copyright');
        return {
            title: _displayTitle(this._settings.get_string('last-image-title'), copyright),
            copyright,
            date: this._formatDate(this._settings.get_string('last-update-date')),
        };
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
        // Skip silently when offline; arm a one-shot listener to retry when
        // connectivity returns. A user-initiated `force` refresh still tries
        // — the user explicitly asked, and a clearer error is more useful
        // than silent no-op in that case.
        if (!force && !this._networkAvailable()) {
            this._armNetworkRetry();
            return;
        }
        this._busy = true;
        this._indicator?.setBusy(true);

        try {
            const today = this._todayString();
            const haveCurrent = this._settings.get_string('last-update-date') === today
                && GLib.file_test(this._settings.get_string('last-image-path'), GLib.FileTest.EXISTS);

            const market = this._resolveMarket();
            const archiveDays = this._settings.get_int('archive-days');
            const images = await this._withRetry(() => this._fetchMetadata(market, archiveDays));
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
                    title: _displayTitle(img.title, img.copyright),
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
                const previousTitle = this._settings.get_string('last-image-title');
                if (!GLib.file_test(today_meta.path, GLib.FileTest.EXISTS))
                    await this._withRetry(() => this._downloadImage(today_meta.url, today_meta.path));
                this._applyWallpaper(today_meta.path);
                this._settings.set_string('last-update-date', today_meta.startdate || today);
                this._settings.set_string('last-image-path', today_meta.path);
                this._settings.set_string('last-image-title', today_meta.title || '');
                this._settings.set_string('last-image-copyright', today_meta.copyright || '');
                this._settings.set_string('last-image-copyright-link', today_meta.copyrightlink || '');

                // Notify only when we actually swapped to a different image
                // (skips first run, where previousTitle is empty, and skips
                // re-applying the same image after force-refresh).
                if (this._settings.get_boolean('notify-on-new-image')
                    && previousTitle
                    && today_meta.title
                    && today_meta.title !== previousTitle) {
                    Main.notify(_('Bing Wallpaper'), today_meta.title);
                }
            }

            this._indicator?.setMetadata(this._currentDisplayMetadata());
            this._indicator?.setArchive(
                cache,
                entry => this._applyArchiveEntry(entry),
                entry => this._applyArchiveEntryAndPin(entry));

            this._pruneOldImages(dir, thumbDir, cache);
            this._enforceDiskCap(dir);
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
                await this._withRetry(() => this._downloadImage(entry.url, entry.path));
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

    // Apply the chosen archive entry and record it as the pinned image.
    // We bypass setPinned()'s "snapshot the live image" path because the
    // entry might be older than the live image — we want THIS entry pinned,
    // identified by its own startdate/title.
    async _applyArchiveEntryAndPin(entry) {
        await this._applyArchiveEntry(entry);
        this._settings.set_boolean('pinned', true);
        this._settings.set_string('pinned-image-path', entry.path);
        this._settings.set_string('pinned-image-title', entry.title || '');
        this._settings.set_string('pinned-image-copyright', entry.copyright || '');
        this._settings.set_string('pinned-image-copyright-link', entry.copyrightlink || '');
        this._settings.set_string('pinned-image-startdate', entry.startdate || '');
        this._indicator?.setPinned(true);
        this._indicator?.setMetadata(this._currentDisplayMetadata());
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

    // Run `fn` and retry once after a short delay on rejection. Wraps Soup
    // calls that can fail on a Wi-Fi blip — without this, a single transient
    // error fires Main.notifyError and the user waits until the next
    // scheduled tick. Sleep honours _cancellable so disable() unblocks.
    async _withRetry(fn, attempts = 2, delaySeconds = 30) {
        let lastErr;
        for (let i = 0; i < attempts; i++) {
            if (this._cancellable?.is_cancelled())
                throw new Error('cancelled');
            try {
                return await fn();
            } catch (e) {
                lastErr = e;
                if (i === attempts - 1)
                    break;
                log(`[bing-wallpaper] transient fetch failure, retrying in ${delaySeconds}s: ${e.message}`);
                try {
                    await this._cancellableSleep(delaySeconds);
                } catch (_e) {
                    throw lastErr;
                }
            }
        }
        throw lastErr;
    }

    _cancellableSleep(seconds) {
        return new Promise((resolve, reject) => {
            let timeoutId = null;
            let cancelHandlerId = null;
            const cleanup = () => {
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = null;
                }
                if (cancelHandlerId && this._cancellable) {
                    this._cancellable.disconnect(cancelHandlerId);
                    cancelHandlerId = null;
                }
            };
            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
                timeoutId = null;
                cleanup();
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            if (this._cancellable) {
                cancelHandlerId = this._cancellable.connect('cancelled', () => {
                    cleanup();
                    reject(new Error('cancelled'));
                });
            }
        });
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
            this._scheduleAccentUpdate(path);
    }

    // GJS is single-threaded so we can't truly background the per-pixel
    // accent extraction, but deferring via idle_add lets the shell paint
    // the new wallpaper before we kick off the JPEG decode + sample loop.
    // The id is tracked so disable() cancels a pending update.
    _scheduleAccentUpdate(path) {
        if (this._accentIdleId) {
            GLib.source_remove(this._accentIdleId);
            this._accentIdleId = null;
        }
        this._accentIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._accentIdleId = null;
            this._applyAccentColor(path);
            return GLib.SOURCE_REMOVE;
        });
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

    // Copy the live wallpaper file into the user's Pictures dir under a
    // recognizable name. We never overwrite — if a file with the candidate
    // name already exists we append " (N)" until we find a free slot.
    saveCurrentImageToPictures() {
        const src = this._settings.get_string('last-image-path');
        if (!src || !GLib.file_test(src, GLib.FileTest.EXISTS)) {
            Main.notify(_('Bing Wallpaper'), _('No image to save yet.'));
            return;
        }

        const picturesDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES)
            ?? GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
        try {
            GLib.mkdir_with_parents(picturesDir, 0o755);
        } catch (e) {
            logError(e, '[bing-wallpaper] could not create Pictures directory');
            Main.notifyError(_('Bing Wallpaper'), e.message ?? String(e));
            return;
        }

        const date = this._settings.get_string('last-update-date') || this._todayString();
        const title = this._settings.get_string('last-image-title') || 'image';
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'image';
        const ext = (src.match(/\.[a-zA-Z0-9]+$/) || ['.jpg'])[0];

        let candidate = GLib.build_filenamev([picturesDir, `bing-${date}-${slug}${ext}`]);
        let n = 1;
        while (GLib.file_test(candidate, GLib.FileTest.EXISTS)) {
            candidate = GLib.build_filenamev([picturesDir, `bing-${date}-${slug} (${n})${ext}`]);
            n++;
        }

        try {
            Gio.File.new_for_path(src).copy(
                Gio.File.new_for_path(candidate),
                Gio.FileCopyFlags.NONE,
                null, null
            );
            Main.notify(_('Bing Wallpaper'), _('Saved to %s').format(candidate));
        } catch (e) {
            logError(e, '[bing-wallpaper] could not save copy');
            Main.notifyError(_('Bing Wallpaper'), e.message ?? String(e));
        }
    }
}
