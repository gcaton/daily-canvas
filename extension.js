// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Shell-process entry point. Runs in the same JS context as gnome-shell, so
// every async resource registered in enable() (timers, Soup session,
// Cancellable, panel indicator) MUST be torn down in disable() — leaks here
// keep code running after the extension is disabled and get the extension
// flagged in review. State that needs to outlive a session is persisted via
// GSettings; nothing else crosses the boundary to prefs.js.
//
// This module is source-agnostic: it owns refresh scheduling, persistence,
// and the panel UI. Per-provider code (Bing, APOD, Unsplash, Pexels,
// Wikimedia) lives under sources/ and is invoked through a uniform
// fetchAvailable() interface.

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

import {SOURCES, getSource, resolveEnabled} from './sources/index.js';
import {matchesResolution, probeJpegDimensions, resolutionDims} from './sources/common.js';

const THUMB_WIDTH = 160;
const THUMB_HEIGHT = 90;
// Archive renders one row per enabled source, newest→oldest left-to-right,
// capped at this many thumbs per row. Determines the menu width via
// INFO_MAX_WIDTH below.
const ARCHIVE_PER_SOURCE = 5;
const ARCHIVE_GRID_SPACING = 6;
// Title/attribution labels are pinned to the archive-grid width so a long
// title doesn't push the menu wider than the thumbnail strip below it.
const INFO_MAX_WIDTH = ARCHIVE_PER_SOURCE * THUMB_WIDTH + (ARCHIVE_PER_SOURCE - 1) * ARCHIVE_GRID_SPACING;
// Hero preview at the top of the menu shows the current wallpaper as a wide
// thumbnail. Width matches the archive grid so the menu has a consistent
// gutter; height is just under 16:9 to keep the menu manageable in size.
const HERO_WIDTH = INFO_MAX_WIDTH;
const HERO_HEIGHT = 240;
const FIRST_REFRESH_DELAY_SECONDS = 5;
// Sources rotate per local midnight; sample a few times early in the day so
// the new image lands soon after a source's daily publish without polling
// all day. Values are minutes-of-day (00:05, 03:00, 09:00 local).
const REFRESH_TIME_OFFSETS_MINUTES = [5, 180, 540];
// Floor on the scheduled delay — guards against same-second rescheduling if
// the clock jumps or our target lands exactly now.
const MIN_RESCHEDULE_SECONDS = 30;
// Soft cap on the wallpaper download dir. A UHD image is ~10MB and the
// archive caps at 30 entries, so the upper bound is ~300MB; 500MB leaves
// headroom for stray files (user-added, pre-prune residuals).
const DISK_CACHE_BYTES = 500 * 1024 * 1024;
// Per Wikimedia API policy our user-agent must identify the project and
// give a way to contact the operator. Other providers (Bing, APOD,
// Unsplash, Pexels) accept this format unchanged.
const USER_AGENT = 'daily-canvas/1.0 (+https://github.com/gcaton/gbw)';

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
        logError(e, '[daily-canvas] could not load image for accent extraction');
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
        super._init(0.0, _('Daily Canvas'));
        this._extension = extension;

        const iconFile = Gio.File.new_for_path(`${extension.path}/icons/daily-canvas-symbolic.svg`);
        this.add_child(new St.Icon({
            gicon: new Gio.FileIcon({file: iconFile}),
            style_class: 'system-status-icon',
        }));

        // Hero preview: wide thumbnail of the current wallpaper at the top
        // of the menu. Sits in a fixed-size container with a placeholder
        // icon shown until an image lands.
        const heroItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._heroBox = new St.Widget({
            width: HERO_WIDTH,
            height: HERO_HEIGHT,
            style: 'background-color: rgba(255,255,255,0.06); border-radius: 8px;',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        this._heroPlaceholder = new St.Icon({
            icon_name: 'image-x-generic-symbolic',
            icon_size: 48,
            style_class: 'dim-label',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._heroBox.add_child(this._heroPlaceholder);
        heroItem.add_child(this._heroBox);
        this.menu.addMenuItem(heroItem);

        this._titleItem = new PopupMenu.PopupMenuItem(_('No wallpaper yet'), {reactive: false});
        this._configureWrappingLabel(this._titleItem.label);
        // Slightly heavier title for visual hierarchy against the dim
        // attribution line beneath it.
        this._titleItem.label.style = 'font-weight: 600;';
        this.menu.addMenuItem(this._titleItem);

        this._attributionItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._configureWrappingLabel(this._attributionItem.label);
        this._attributionItem.label.add_style_class_name('dim-label');
        this.menu.addMenuItem(this._attributionItem);

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._statusItem.label.add_style_class_name('dim-label');
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const toolbar = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const toolbarColumn = new St.BoxLayout({
            vertical: true,
            x_expand: true,
        });
        const toolbarBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 12px;',
        });
        this._toolbarHint = new St.Label({
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.85em; opacity: 0.7; padding-top: 4px; min-height: 1.2em;',
        });
        const attachHint = (btn, getText) => {
            btn.connect('notify::hover', () => {
                this._toolbarHint.text = btn.hover ? getText() : '';
            });
        };
        const makeToolButton = (iconName, accessibleName, onClick) => {
            const btn = new St.Button({
                style_class: 'button',
                style: 'padding: 6px; border-radius: 6px;',
                can_focus: true,
                track_hover: true,
                child: new St.Icon({icon_name: iconName, icon_size: 16}),
            });
            btn.set_accessible_name(accessibleName);
            btn.connect('clicked', () => {
                onClick();
            });
            attachHint(btn, () => accessibleName);
            return btn;
        };
        toolbarBox.add_child(makeToolButton('go-previous-symbolic', _('Previous image'),
            () => this._extension.navigateArchive(-1)));
        toolbarBox.add_child(makeToolButton('media-playlist-shuffle-symbolic', _('Random from archive'),
            () => this._extension.randomArchiveImage()));
        toolbarBox.add_child(makeToolButton('go-next-symbolic', _('Next image'),
            () => this._extension.navigateArchive(1)));
        toolbarBox.add_child(makeToolButton('document-open-symbolic', _('Open current image'),
            () => this._extension.openCurrentImage()));
        toolbarBox.add_child(makeToolButton('document-save-as-symbolic', _('Save copy to Pictures'),
            () => this._extension.saveCurrentImageToPictures()));
        toolbarBox.add_child(makeToolButton('web-browser-symbolic', _('Open source page'),
            () => this._extension.openAttributionLink()));

        this._pinButton = new St.Button({
            style_class: 'button',
            style: 'padding: 6px; border-radius: 6px;',
            can_focus: true,
            track_hover: true,
            toggle_mode: true,
            child: new St.Icon({icon_name: 'non-starred-symbolic', icon_size: 16}),
        });
        this._pinButton.set_accessible_name(_('Pin current image'));
        this._pinButton.connect('clicked', () => {
            this._extension.setPinned(this._pinButton.checked);
        });
        attachHint(this._pinButton,
            () => this._pinButton.checked ? _('Unpin current image') : _('Pin current image'));
        toolbarBox.add_child(this._pinButton);

        toolbarBox.add_child(makeToolButton('view-refresh-symbolic', _('Refresh now'),
            () => this._extension.refresh(true)));

        toolbarColumn.add_child(toolbarBox);
        toolbarColumn.add_child(this._toolbarHint);
        toolbar.add_child(toolbarColumn);
        this.menu.addMenuItem(toolbar);

        // One row per enabled source, filled by the extension.
        this._archiveContainer = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._archiveBox = new St.BoxLayout({vertical: true, x_expand: true});
        this._archiveBox.style = `spacing: ${ARCHIVE_GRID_SPACING}px;`;
        this._archiveContainer.add_child(this._archiveBox);
        this.menu.addMenuItem(this._archiveContainer);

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

    // Swap the hero preview to a new path. Falls back to the placeholder
    // icon if the path is empty or the file is missing (e.g. pruned).
    setHero(path) {
        if (this._heroImage) {
            this._heroBox.remove_child(this._heroImage);
            this._heroImage = null;
        }
        if (path && GLib.file_test(path, GLib.FileTest.EXISTS)) {
            const uri = Gio.File.new_for_path(path).get_uri();
            this._heroImage = new St.Widget({
                style: `background-image: url("${uri}");`
                    + ` background-size: cover; background-position: center;`
                    + ` border-radius: 8px;`,
                x_expand: true,
                y_expand: true,
            });
            this._heroBox.add_child(this._heroImage);
            this._heroPlaceholder.visible = false;
        } else {
            this._heroPlaceholder.visible = true;
        }
    }

    // metadata: {title, attribution, license, sourceName, date}
    setMetadata({title, attribution, license, sourceName, date}) {
        this._titleItem.label.text = title || _('Daily Canvas');
        const parts = [];
        if (sourceName) parts.push(sourceName);
        if (attribution) parts.push(attribution);
        if (license) parts.push(license);
        this._attributionItem.label.text = parts.join(' · ');

        const base = date ? _('Last update: %s').format(date) : '';
        const pinned = this._pinButton?.checked ? _('Pinned') : '';
        this._statusItem.label.text = [base, pinned].filter(s => s).join(' · ');
    }

    setPinned(pinned) {
        if (this._pinButton.checked !== pinned)
            this._pinButton.checked = pinned;
        this._pinButton.child.icon_name = pinned ? 'starred-symbolic' : 'non-starred-symbolic';
    }

    setArchive(entries, onActivate, onActivateAndPin, currentPath = '', activeSourceId = '', enabledOrder = []) {
        this._archiveBox.destroy_all_children();

        // Group entries by source; sort newest-first within each group so
        // the leftmost thumb on each row is the most recent.
        const bySource = new Map();
        for (const e of entries || []) {
            if (!bySource.has(e.source))
                bySource.set(e.source, []);
            bySource.get(e.source).push(e);
        }
        for (const list of bySource.values()) {
            list.sort((a, b) => {
                // cachedAt (epoch seconds) is the precise recency stamp
                // written by refresh(); equal values fall back to YYYYMMDD
                // startdate. Without cachedAt every local pick collides on
                // today's date and the row order is meaningless.
                const ka = a.cachedAt ?? 0;
                const kb = b.cachedAt ?? 0;
                if (kb !== ka)
                    return kb - ka;
                return (b.startdate || '').localeCompare(a.startdate || '');
            });
        }

        // Render rows in enabled-sources order so a freshly-toggled source
        // appears immediately (with an empty placeholder) instead of waiting
        // for its first fetch to slot it into the cache.
        const order = enabledOrder.length ? enabledOrder : [...bySource.keys()];
        if (!order.length) {
            const empty = new St.Label({
                text: _('No sources enabled'),
                style_class: 'dim-label',
                style: 'padding: 6px;',
            });
            this._archiveBox.add_child(empty);
            return;
        }

        for (const sourceId of order) {
            const sourceEntries = (bySource.get(sourceId) || []).slice(0, ARCHIVE_PER_SOURCE);
            const isActive = sourceId === activeSourceId;
            const sourceMeta = getSource(sourceId);
            const sourceName = sourceMeta?.name || sourceId;

            // Tinted background + bolder header on the row whose source is
            // today's wallpaper pick. Orthogonal to the per-thumb "current
            // wallpaper" ring below.
            const rowGroup = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                style: isActive
                    ? 'padding: 6px; border-radius: 6px; background-color: rgba(120, 174, 237, 0.18);'
                    : 'padding: 6px;',
            });

            const headerLabel = new St.Label({
                text: isActive ? `${sourceName} · ${_('today')}` : sourceName,
                style: isActive
                    ? 'font-weight: 700; font-size: 0.9em; padding-bottom: 4px;'
                    : 'font-weight: 600; font-size: 0.9em; padding-bottom: 4px; opacity: 0.85;',
            });
            rowGroup.add_child(headerLabel);

            const row = new St.BoxLayout({vertical: false});
            row.style = `spacing: ${ARCHIVE_GRID_SPACING}px;`;

            if (!sourceEntries.length) {
                const placeholder = new St.Label({
                    text: _('No images yet'),
                    style_class: 'dim-label',
                    style: 'padding: 4px 0;',
                });
                row.add_child(placeholder);
            }

            for (const entry of sourceEntries) {
                // Ring the active archive entry so the live wallpaper is
                // identifiable in the grid (matters when the user has pinned
                // an older entry — the hero shows it but the grid otherwise
                // has no marker for which thumb is current).
                const isCurrent = !!currentPath && entry.path === currentPath;
                const buttonStyle = isCurrent
                    ? 'padding: 0; border-radius: 4px; box-shadow: 0 0 0 2px rgba(120, 174, 237, 0.95);'
                    : 'padding: 0; border-radius: 4px;';
                const button = new St.Button({
                    style_class: 'button',
                    style: buttonStyle,
                    x_expand: false,
                    can_focus: true,
                    // Listen for primary AND secondary clicks; primary applies,
                    // secondary applies + pins (decided in the clicked handler).
                    button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
                });
                const dateLabel = entry.startdate
                    ? `${entry.startdate.slice(0, 4)}-${entry.startdate.slice(4, 6)}-${entry.startdate.slice(6, 8)}`
                    : '';
                const tooltipBase = [dateLabel, entry.title || ''].filter(s => s).join(' — ');
                const tooltip = tooltipBase
                    ? `${tooltipBase} (${_('right-click to pin')})`
                    : _('right-click to pin');
                button.set_accessible_name(tooltip);

                const thumb = new St.Widget({
                    width: THUMB_WIDTH,
                    height: THUMB_HEIGHT,
                    layout_manager: new Clutter.BinLayout(),
                    style: 'border-radius: 4px; background-color: rgba(255,255,255,0.06);',
                });
                // Prefer the small thumbnail; fall back to the full image
                // when the thumb URL failed to download (silent partial-fail
                // mode — the alternative is leaving a permanent placeholder).
                let imagePath = '';
                if (entry.thumbPath && GLib.file_test(entry.thumbPath, GLib.FileTest.EXISTS))
                    imagePath = entry.thumbPath;
                else if (entry.path && GLib.file_test(entry.path, GLib.FileTest.EXISTS))
                    imagePath = entry.path;
                if (imagePath) {
                    const uri = Gio.File.new_for_path(imagePath).get_uri();
                    thumb.add_child(new St.Widget({
                        width: THUMB_WIDTH,
                        height: THUMB_HEIGHT,
                        style: `background-image: url("${uri}");`
                            + ` background-size: cover; background-position: center;`
                            + ` border-radius: 4px;`,
                        x_expand: true,
                        y_expand: true,
                    }));
                } else {
                    thumb.add_child(new St.Icon({
                        icon_name: 'image-loading-symbolic',
                        icon_size: 24,
                        style_class: 'dim-label',
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                        x_expand: true,
                        y_expand: true,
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
            }

            rowGroup.add_child(row);
            this._archiveBox.add_child(rowGroup);
        }
    }
});

export default class DailyCanvasExtension extends Extension {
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

        // React to source toggling: purge files belonging to sources the
        // user just disabled, and force a refresh if the live wallpaper's
        // source got disabled. Stash the previous list so we can diff.
        this._enabledSourcesPrev = this._settings.get_strv('enabled-sources');
        this._enabledSourcesHandler = this._settings.connect(
            'changed::enabled-sources', () => this._onEnabledSourcesChanged());
    }

    // Sweep download + thumbs dirs, removing files whose YYYYMMDD prefix is
    // older than the oldest entry currently cached. We deliberately:
    //   - skip files without a parseable {source}_{YYYYMMDD}_ prefix;
    //   - keep last-image-path even if older than the cutoff, so a pinned
    //     image isn't deleted out from under the live wallpaper;
    //   - silently ignore enumeration / unlink failures — best-effort cleanup.
    _pruneOldImages(dir, thumbDir, cache) {
        // Cutoff must match the date-prefix `_safeFilename` puts on disk
        // (startdate → fetchedAt). Using fetchedAt-first here makes the cutoff
        // collapse to today on every refresh, which then deletes every file
        // whose filename carries a real photo date — wiping the thumbs the
        // backfill just wrote a few lines above.
        const dates = cache
            .map(e => e.startdate || e.fetchedAt)
            .filter(s => /^\d{8}$/.test(s));
        if (!dates.length)
            return;
        const cutoff = dates.reduce((a, b) => a < b ? a : b);
        const protectedPaths = new Set([
            this._settings.get_string('last-image-path'),
            this._settings.get_string('pinned-image-path'),
        ].filter(p => p));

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
                    // Filenames are `{source}_{YYYYMMDD}_{tail}`.
                    const m = name.match(/^[a-z]+_(\d{8})_/);
                    if (!m || m[1] >= cutoff)
                        continue;
                    const path = GLib.build_filenamev([target, name]);
                    if (protectedPaths.has(path))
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
            logError(e, '[daily-canvas] could not subscribe to logind PrepareForSleep');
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
        if (this._enabledSourcesHandler && this._settings) {
            this._settings.disconnect(this._enabledSourcesHandler);
            this._enabledSourcesHandler = null;
        }
        this._enabledSourcesPrev = null;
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
        this._indicator.setHero(this._currentDisplayPath());
        // Always render: the row-per-source layout shows enabled sources
        // even with an empty cache, so the user sees what's configured.
        this._renderArchive(this._readArchiveCache());
    }

    // Resolve the path of whatever the indicator should treat as "current"
    // — pinned snapshot wins, otherwise the live wallpaper. Used by the
    // hero preview and the active-entry ring in the archive grid.
    _currentDisplayPath() {
        const pinned = this._settings.get_boolean('pinned');
        const key = pinned ? 'pinned-image-path' : 'last-image-path';
        return this._settings.get_string(key);
    }

    // Toggle pin state. When pinning, snapshot the live image into the
    // dedicated pinned-* keys so the indicator can show the pinned image
    // unambiguously and we have a stable record independent of the
    // last-image-* keys (which the daily refresh will overwrite even while
    // we're pinned).
    setPinned(pinned) {
        this._settings.set_boolean('pinned', pinned);
        if (pinned)
            this._capturePinnedSnapshot();
        else
            this._clearPinnedSnapshot();
        this._indicator?.setMetadata(this._currentDisplayMetadata());
        this._indicator?.setHero(this._currentDisplayPath());
        this._renderArchive(this._readArchiveCache());
        if (!pinned)
            this.refresh(true);
    }

    _capturePinnedSnapshot() {
        const fields = [
            'source', 'source-id', 'path', 'title',
            'attribution', 'attribution-link', 'license',
        ];
        for (const f of fields)
            this._settings.set_string(`pinned-image-${f}`, this._settings.get_string(`last-image-${f}`));
        this._settings.set_string('pinned-image-startdate', this._settings.get_string('last-update-date'));
    }

    _clearPinnedSnapshot() {
        const keys = [
            'pinned-image-source', 'pinned-image-source-id',
            'pinned-image-path', 'pinned-image-title',
            'pinned-image-attribution', 'pinned-image-attribution-link',
            'pinned-image-license', 'pinned-image-startdate',
        ];
        for (const k of keys)
            this._settings.set_string(k, '');
    }

    // Single source of truth for what the indicator shows: when pinned, the
    // pinned snapshot wins; otherwise the live last-image-* values. Returns
    // the shape Indicator.setMetadata expects.
    _currentDisplayMetadata() {
        const pinned = this._settings.get_boolean('pinned');
        const prefix = pinned ? 'pinned-image-' : 'last-image-';
        const get = key => this._settings.get_string(`${prefix}${key}`);
        const sourceId = get('source');
        const sourceMeta = sourceId ? getSource(sourceId) : null;
        const dateKey = pinned ? get('startdate') : this._settings.get_string('last-update-date');
        return {
            title: get('title'),
            attribution: get('attribution'),
            license: get('license'),
            sourceName: sourceMeta?.name ?? '',
            date: this._formatDate(dateKey),
        };
    }

    _formatDate(yyyymmdd) {
        if (!yyyymmdd || yyyymmdd.length !== 8)
            return yyyymmdd || '';
        return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
    }

    _resolveDownloadDir() {
        const configured = this._settings.get_string('download-folder');
        if (configured)
            return configured;
        return GLib.build_filenamev([GLib.get_user_data_dir(), 'backgrounds', 'daily-canvas']);
    }

    // Compose the args bag passed into a provider's fetchAvailable. Reads
    // current settings; the source can ignore fields it doesn't use.
    _providerArgs(count) {
        return {
            apiKey: this._apiKeyFor.bind(this),  // bound below — overwritten per call
            resolution: this._settings.get_string('resolution'),
            market: this._settings.get_string('bing-market'),
            count,
            session: this._session,
            signal: this._cancellable,
        };
    }

    // Map source-id → API key gschema key. Returns '' when no key is set or
    // when the source doesn't need one.
    _apiKeyFor(sourceId) {
        const map = {
            unsplash: 'unsplash-api-key',
            pexels: 'pexels-api-key',
            apod: 'nasa-api-key',
        };
        const key = map[sourceId];
        return key ? this._settings.get_string(key) : '';
    }

    // Source whose image is today's wallpaper — used to highlight that row
    // in the menu. This is the random non-Bing pick when one exists; Bing is
    // implicitly always-today and gets no distinct highlight.
    _activeSourceId() {
        const enabled = this._settings.get_strv('enabled-sources');
        if (!enabled.length)
            return '';
        const stored = this._settings.get_string('today-other-source');
        if (stored && enabled.includes(stored))
            return stored;
        // Fallback: only Bing enabled, or no pick yet — point at the live
        // image's source so the row with the wallpaper still highlights.
        return this._settings.get_string('last-image-source')
            || (enabled.includes('bing') ? 'bing' : enabled[0]);
    }

    // Single chokepoint for pushing an archive snapshot into the indicator
    // so all six call sites stay in lockstep on the parameter set the row-
    // per-source renderer needs.
    _renderArchive(cache) {
        if (!this._indicator)
            return;
        this._indicator.setArchive(
            cache,
            entry => this._applyArchiveEntry(entry),
            entry => this._applyArchiveEntryAndPin(entry),
            this._currentDisplayPath(),
            this._activeSourceId(),
            this._settings.get_strv('enabled-sources'),
        );
    }

    // Pick today's sources. Bing — when enabled — is always pulled because its
    // daily image is curated for today. A second enabled source is chosen at
    // random and becomes the wallpaper; the random pick is persisted so it
    // stays stable through the day's scheduled refreshes, and re-rolled on
    // day rollover or on a forced refresh.
    //
    // Returns {bing, picked} where:
    //   - picked: the source whose image becomes today's wallpaper
    //   - bing:   Bing source object if enabled AND distinct from picked, so
    //             refresh() also fetches it for the cache; null otherwise
    // Returns null when no sources are enabled at all.
    _selectTodaySources(force = false) {
        const enabled = resolveEnabled(this._settings.get_strv('enabled-sources'));
        if (!enabled.length)
            return null;

        const bing = enabled.find(s => s.id === 'bing') || null;
        const others = enabled.filter(s => s.id !== 'bing');

        // Only Bing enabled — it's the wallpaper, no separate fetch.
        if (!others.length)
            return {bing: null, picked: bing};

        const today = this._todayString();
        const lastUpdate = this._settings.get_string('last-update-date');
        const dayChanged = lastUpdate !== today;
        let pickedId = this._settings.get_string('today-other-source');

        // Re-roll on day change, forced refresh, or when the stored pick is
        // no longer enabled (user toggled it off, or first run).
        if (force || dayChanged || !others.some(s => s.id === pickedId)) {
            pickedId = others[Math.floor(Math.random() * others.length)].id;
            this._settings.set_string('today-other-source', pickedId);
        }
        const picked = others.find(s => s.id === pickedId) || others[0];

        return {bing, picked};
    }

    // Persist successful fetch timestamp so Skip-to-next can rate-limit.
    _markSourceFetched(sourceId) {
        let map = {};
        try {
            map = JSON.parse(this._settings.get_string('source-last-fetched')) ?? {};
        } catch (_e) {
            map = {};
        }
        map[sourceId] = Math.floor(Date.now() / 1000);
        this._settings.set_string('source-last-fetched', JSON.stringify(map));
    }

    // Fetch one source's available entries, path them into the download dir,
    // pre-filter on resolution, and stamp the survivors with cachedAt so the
    // archive grid can sort newest-first. Returns null when the source has no
    // matching candidates; throws on outright network/API failure (caller is
    // responsible for deciding whether that's fatal).
    async _pullSource(source, dir, thumbDir, dims, count, nowEpoch) {
        const args = {
            apiKey: this._apiKeyFor(source.id),
            resolution: this._settings.get_string('resolution'),
            market: this._settings.get_string('bing-market'),
            localFolder: this._settings.get_string('local-folder'),
            count,
            session: this._session,
            signal: this._cancellable,
        };
        const rawEntries = await this._withRetry(() => source.fetchAvailable(args));
        this._markSourceFetched(source.id);
        log(`[daily-canvas] ${source.id}: ${rawEntries.length} entries returned`);

        // Path each entry against the local download dir using a source-
        // prefixed filename. The prefix lets the disable-source purge identify
        // a file's origin from its name alone. Providers may pre-populate
        // path/thumbPath when their entries already live on disk (e.g. local-
        // folder) — in that case we preserve those paths so we never copy or
        // rewrite files outside our managed download dir.
        const sized = rawEntries.map(e => ({
            ...e,
            path: e.path || GLib.build_filenamev([dir, this._safeFilename(e, e.url)]),
            thumbPath: e.thumbPath || GLib.build_filenamev([thumbDir, this._safeFilename(e, e.thumbUrl)]),
        }));

        const candidates = sized.filter(e => matchesResolution(e, dims.width, dims.height));
        if (!candidates.length)
            return null;

        const entries = candidates.slice(0, ARCHIVE_PER_SOURCE).map(e => ({
            ...e,
            cachedAt: nowEpoch,
        }));
        return {candidates, entries};
    }

    // `force` skips the "already-have-today's-image" short-circuit. Used by
    // the menu's "Refresh now" item and after un-pinning. The _busy flag
    // serializes with _applyArchiveEntry so two concurrent runs can't
    // race on Soup writes or wallpaper application.
    async refresh(force) {
        if (this._busy)
            return;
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

            const sel = this._selectTodaySources(force);
            if (!sel) {
                log('[daily-canvas] refresh: no enabled sources, nothing to fetch');
                return;
            }

            const dir = this._resolveDownloadDir();
            GLib.mkdir_with_parents(dir, 0o755);
            const thumbDir = GLib.build_filenamev([dir, 'thumbs']);
            GLib.mkdir_with_parents(thumbDir, 0o755);

            const dims = resolutionDims(this._settings.get_string('resolution'));
            const archiveDays = this._settings.get_int('archive-days');
            const nowEpoch = Math.floor(Date.now() / 1000);

            // Fetch the wallpaper-bearing source first; if it fails outright,
            // bail before touching state. Bing (when present and distinct) is
            // a best-effort cache-only fetch — its failure must not stop the
            // wallpaper rotation.
            const pickedBatch = await this._pullSource(
                sel.picked, dir, thumbDir, dims, archiveDays, nowEpoch);
            if (!pickedBatch) {
                log(`[daily-canvas] ${sel.picked.id}: no usable entries; keeping current wallpaper`);
                return;
            }

            // Apply unless pinned, or we already have today's image and the
            // user didn't force-refresh. We download today's image first;
            // archive thumbs are backfilled below across the whole cache so
            // cross-source entries don't get stuck on placeholders.
            const pinned = this._settings.get_boolean('pinned');
            let applied = pickedBatch.entries[0];
            if (!pinned && (force || !haveCurrent)) {
                applied = await this._fetchAndVerifyEntry(pickedBatch.candidates, dims);
                if (!applied) {
                    log(`[daily-canvas] ${sel.picked.id}: every candidate failed dim probe; keeping current wallpaper`);
                    return;
                }
                this._applyEntry(applied);
            }

            // Best-effort Bing companion fetch — its result feeds the cache
            // (so the Bing row stays current) but never affects the wallpaper.
            let bingBatch = null;
            if (sel.bing) {
                try {
                    bingBatch = await this._pullSource(
                        sel.bing, dir, thumbDir, dims, archiveDays, nowEpoch);
                } catch (e) {
                    log(`[daily-canvas] bing companion fetch failed: ${e.message ?? e}`);
                }
            }

            // Build new archive cache: today's fresh picks (picked + bing)
            // lead, deduped against previous cache by (source, sourceId) so a
            // re-pick refreshes the slot rather than stacking dupes or wiping
            // history. cachedAt is the precise sort key the menu uses to
            // order rows newest-first within each source.
            const todayBatch = [
                ...pickedBatch.entries,
                ...(bingBatch?.entries ?? []),
            ];
            const previousCache = this._readArchiveCache();
            const seen = new Set(todayBatch.map(e => `${e.source}|${e.sourceId}`));
            const perSourceCounts = new Map();
            for (const e of todayBatch)
                perSourceCounts.set(e.source, (perSourceCounts.get(e.source) || 0) + 1);
            const carryover = [];
            for (const e of previousCache) {
                const key = `${e.source}|${e.sourceId}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                const n = perSourceCounts.get(e.source) || 0;
                if (n >= ARCHIVE_PER_SOURCE)
                    continue;
                perSourceCounts.set(e.source, n + 1);
                carryover.push(e);
            }
            const newCache = [...todayBatch, ...carryover];
            this._settings.set_string('archive-cache', JSON.stringify(newCache));

            // Download missing thumbs for the WHOLE cache, not just today's
            // candidates. Entries from other sources keep stale thumbPaths
            // pointing at files that may have failed initial download or
            // been pruned — a Bing-day refresh should still backfill the
            // Wikimedia thumb that 404'd last week. allSettled so one bad
            // URL doesn't kill the rest of the archive grid.
            await Promise.allSettled(newCache.map(e => {
                if (!e.thumbUrl || !e.thumbPath)
                    return Promise.resolve();
                if (GLib.file_test(e.thumbPath, GLib.FileTest.EXISTS))
                    return Promise.resolve();
                return this._downloadImage(e.thumbUrl, e.thumbPath).catch(err => {
                    log(`[daily-canvas] thumb download failed for ${e.thumbUrl}: ${err.message}`);
                });
            }));

            // Notify only when we actually swapped to a different image
            // (skips first run, where previousTitle is empty, and skips
            // re-applying the same image after force-refresh).
            const previousTitle = this._settings.get_string('last-image-title');
            if (applied && !pinned
                && this._settings.get_boolean('notify-on-new-image')
                && previousTitle && applied.title
                && applied.title !== previousTitle) {
                Main.notify(_('Daily Canvas'), applied.title);
            }

            this._indicator?.setMetadata(this._currentDisplayMetadata());
            this._indicator?.setHero(this._currentDisplayPath());
            this._renderArchive(newCache);

            this._pruneOldImages(dir, thumbDir, newCache);
            this._enforceDiskCap(dir);
        } catch (e) {
            logError(e, '[daily-canvas] refresh failed');
            Main.notifyError(_('Daily Canvas'), e.message ?? String(e));
        } finally {
            this._busy = false;
            this._indicator?.setBusy(false);
        }
    }

    // Locate the live wallpaper in the archive cache. Returns -1 if it's
    // not present (e.g. the source was just disabled and the entry purged,
    // or the cache was rebuilt without it).
    _findCurrentArchiveIndex(cache) {
        const livePath = this._settings.get_string('last-image-path');
        return cache.findIndex(e => e.path === livePath);
    }

    // Navigate the archive cache by `direction` (+1 next, -1 previous) with
    // wrap-around. Cache is ordered newest-first so +1 walks back in time.
    // If the live image isn't in the cache we land on the newest (next) or
    // oldest (previous) entry as a sensible starting point.
    async navigateArchive(direction) {
        const cache = this._readArchiveCache();
        if (!cache.length) {
            Main.notify(_('Daily Canvas'), _('No archive yet.'));
            return;
        }
        const current = this._findCurrentArchiveIndex(cache);
        const idx = current === -1
            ? (direction > 0 ? 0 : cache.length - 1)
            : (current + direction + cache.length) % cache.length;
        await this._applyArchiveEntry(cache[idx]);
    }

    async randomArchiveImage() {
        const cache = this._readArchiveCache();
        if (!cache.length) {
            Main.notify(_('Daily Canvas'), _('No archive yet.'));
            return;
        }
        const current = this._findCurrentArchiveIndex(cache);
        if (cache.length === 1) {
            await this._applyArchiveEntry(cache[0]);
            return;
        }
        let pick;
        do {
            pick = Math.floor(Math.random() * cache.length);
        } while (pick === current);
        await this._applyArchiveEntry(cache[pick]);
    }

    // Source toggle handler. When enabled-sources changes, diff against the
    // stashed previous list; for any source we just disabled, purge its
    // entries from the archive cache and delete the corresponding files
    // from disk. Live and pinned images are protected (the live one will
    // be replaced on the next refresh anyway).
    _onEnabledSourcesChanged() {
        const newList = this._settings.get_strv('enabled-sources');
        const removed = (this._enabledSourcesPrev || [])
            .filter(id => !newList.includes(id));
        this._enabledSourcesPrev = newList;
        if (!removed.length)
            return;

        log(`[daily-canvas] sources disabled: ${removed.join(',')} — purging files`);
        const removedSet = new Set(removed);
        const cache = this._readArchiveCache();
        const survivors = cache.filter(e => !removedSet.has(e.source));
        const purged = cache.filter(e => removedSet.has(e.source));
        this._settings.set_string('archive-cache', JSON.stringify(survivors));

        const protectedPaths = new Set([
            this._settings.get_string('last-image-path'),
            this._settings.get_string('pinned-image-path'),
        ].filter(p => p));
        // Only delete files we actually own. Two layers of defense:
        //   - Source declares `ownsFiles: false` (local-folder) → never touch.
        //   - Path must live under our download dir; guards against an entry
        //     whose source got removed entirely between writes (no descriptor
        //     left to consult), and against any future source that forgets
        //     the flag.
        const downloadDir = this._resolveDownloadDir();
        const ownedPrefix = downloadDir.endsWith('/') ? downloadDir : `${downloadDir}/`;
        for (const e of purged) {
            const sourceMeta = getSource(e.source);
            if (sourceMeta && sourceMeta.ownsFiles === false)
                continue;
            for (const p of [e.path, e.thumbPath]) {
                if (!p || protectedPaths.has(p))
                    continue;
                if (!p.startsWith(ownedPrefix))
                    continue;
                try {
                    Gio.File.new_for_path(p).delete(null);
                } catch (_e) {
                    // best-effort
                }
            }
        }

        // If the live wallpaper came from a now-disabled source, refresh
        // immediately so we're not displaying it any longer than necessary.
        const liveSource = this._settings.get_string('last-image-source');
        if (liveSource && removedSet.has(liveSource)) {
            log(`[daily-canvas] live wallpaper was from disabled source ${liveSource}; forcing refresh`);
            this.refresh(true);
        } else {
            // Otherwise just update the archive grid in place.
            this._renderArchive(survivors);
        }
    }

    // Walk `candidates` in order: download each, probe its JPEG dims if the
    // provider didn't supply them, and return the first one that matches the
    // user's resolution. Used by refresh() to avoid applying a portrait /
    // undersized APOD entry after the pre-filter passed it through on
    // unknown dims.
    async _fetchAndVerifyEntry(candidates, dims) {
        for (const entry of candidates) {
            try {
                if (!GLib.file_test(entry.path, GLib.FileTest.EXISTS))
                    await this._withRetry(() => this._downloadImage(entry.url, entry.path));
            } catch (e) {
                log(`[daily-canvas] download failed for ${entry.url}: ${e.message}`);
                continue;
            }
            if (!entry.width || !entry.height) {
                const probed = probeJpegDimensions(entry.path);
                if (probed) {
                    entry.width = probed.width;
                    entry.height = probed.height;
                }
            }
            if (matchesResolution(entry, dims.width, dims.height))
                return entry;
            log(`[daily-canvas] entry ${entry.sourceId} fails resolution check (${entry.width}x${entry.height})`);
        }
        return null;
    }

    _readArchiveCache() {
        try {
            const cached = JSON.parse(this._settings.get_string('archive-cache'));
            return Array.isArray(cached) ? cached : [];
        } catch (_e) {
            return [];
        }
    }

    // Apply an entry as the current wallpaper and persist last-image-* state.
    // Used both by refresh() and _applyArchiveEntry; centralised so the keys
    // can never drift out of sync.
    _applyEntry(entry) {
        this._applyWallpaper(entry.path);
        this._settings.set_string('last-update-date', entry.startdate || this._todayString());
        this._settings.set_string('last-image-source', entry.source || '');
        this._settings.set_string('last-image-source-id', entry.sourceId || '');
        this._settings.set_string('last-image-path', entry.path);
        this._settings.set_string('last-image-title', entry.title || '');
        this._settings.set_string('last-image-attribution', entry.attribution || '');
        this._settings.set_string('last-image-attribution-link', entry.attributionLink || '');
        this._settings.set_string('last-image-license', entry.licenseLabel || '');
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
            this._applyEntry(entry);
            this._indicator?.setMetadata(this._currentDisplayMetadata());
            this._indicator?.setHero(this._currentDisplayPath());
            this._renderArchive(this._readArchiveCache());
        } catch (e) {
            logError(e, '[daily-canvas] archive apply failed');
            Main.notifyError(_('Daily Canvas'), e.message ?? String(e));
        } finally {
            this._busy = false;
            this._indicator?.setBusy(false);
        }
    }

    // Apply the chosen archive entry and record it as the pinned image.
    // We bypass setPinned()'s "snapshot the live image" path because the
    // entry might be older than the live image — we want THIS entry pinned,
    // identified by its own startdate/title/source.
    async _applyArchiveEntryAndPin(entry) {
        await this._applyArchiveEntry(entry);
        this._settings.set_boolean('pinned', true);
        this._settings.set_string('pinned-image-source', entry.source || '');
        this._settings.set_string('pinned-image-source-id', entry.sourceId || '');
        this._settings.set_string('pinned-image-path', entry.path);
        this._settings.set_string('pinned-image-title', entry.title || '');
        this._settings.set_string('pinned-image-attribution', entry.attribution || '');
        this._settings.set_string('pinned-image-attribution-link', entry.attributionLink || '');
        this._settings.set_string('pinned-image-license', entry.licenseLabel || '');
        this._settings.set_string('pinned-image-startdate', entry.startdate || '');
        this._indicator?.setPinned(true);
        this._indicator?.setMetadata(this._currentDisplayMetadata());
        this._indicator?.setHero(this._currentDisplayPath());
        this._renderArchive(this._readArchiveCache());
    }

    _todayString() {
        return GLib.DateTime.new_now_local().format('%Y%m%d');
    }

    // Sources control the URL we derive these names from, so sanitize before
    // touching the filesystem — never trust upstream input as a path. The
    // source prefix lets the disable-source purge identify origin from name.
    _safeFilename(entry, url) {
        const source = (entry.source || 'unknown').replace(/[^a-z0-9]+/gi, '');
        const date = entry.startdate || entry.fetchedAt || this._todayString();
        const tail = (url || '').split('/').pop().split('?')[0] || 'image.jpg';
        const sanitized = tail.replace(/[^a-zA-Z0-9._-]+/g, '_');
        return `${source}_${date}_${sanitized}`;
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
                log(`[daily-canvas] transient fetch failure, retrying in ${delaySeconds}s: ${e.message}`);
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
                // Gio.Cancellable.connect takes only the callback in GJS;
                // passing a signal name as the first arg trips a runtime
                // warning and silently breaks the cancellation hookup.
                cancelHandlerId = this._cancellable.connect(() => {
                    cleanup();
                    reject(new Error('cancelled'));
                });
            }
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
                logError(e, '[daily-canvas] could not update lock screen');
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
                log('[daily-canvas] accent-color key not present on this GNOME version, skipping');
                return;
            }
            iface.set_string('accent-color', accent);
            log(`[daily-canvas] set accent-color to ${accent}`);
        } catch (e) {
            logError(e, '[daily-canvas] accent-color update failed');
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
            logError(e, '[daily-canvas] could not open image');
        }
    }

    openAttributionLink() {
        const link = this._settings.get_string('last-image-attribution-link');
        if (!link)
            return;
        try {
            Gio.AppInfo.launch_default_for_uri(link, null);
        } catch (e) {
            logError(e, '[daily-canvas] could not open attribution link');
        }
    }

    // Copy the live wallpaper file into the user's Pictures dir under a
    // recognizable name. We never overwrite — if a file with the candidate
    // name already exists we append " (N)" until we find a free slot.
    saveCurrentImageToPictures() {
        const src = this._settings.get_string('last-image-path');
        if (!src || !GLib.file_test(src, GLib.FileTest.EXISTS)) {
            Main.notify(_('Daily Canvas'), _('No image to save yet.'));
            return;
        }

        const picturesDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES)
            ?? GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
        try {
            GLib.mkdir_with_parents(picturesDir, 0o755);
        } catch (e) {
            logError(e, '[daily-canvas] could not create Pictures directory');
            Main.notifyError(_('Daily Canvas'), e.message ?? String(e));
            return;
        }

        const source = this._settings.get_string('last-image-source') || 'image';
        const date = this._settings.get_string('last-update-date') || this._todayString();
        const title = this._settings.get_string('last-image-title') || 'image';
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'image';
        const ext = (src.match(/\.[a-zA-Z0-9]+$/) || ['.jpg'])[0];

        const baseName = `daily-${source}-${date}-${slug}`;
        let candidate = GLib.build_filenamev([picturesDir, `${baseName}${ext}`]);
        let n = 1;
        while (GLib.file_test(candidate, GLib.FileTest.EXISTS)) {
            candidate = GLib.build_filenamev([picturesDir, `${baseName} (${n})${ext}`]);
            n++;
        }

        try {
            Gio.File.new_for_path(src).copy(
                Gio.File.new_for_path(candidate),
                Gio.FileCopyFlags.NONE,
                null, null
            );
            Main.notify(_('Daily Canvas'), _('Saved to %s').format(candidate));
        } catch (e) {
            logError(e, '[daily-canvas] could not save copy');
            Main.notifyError(_('Daily Canvas'), e.message ?? String(e));
        }
    }
}
