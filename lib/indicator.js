// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Panel indicator: owns the menu UI and nothing else. All state arrives
// through the setter methods below; user actions are forwarded to the
// extension object passed into the constructor.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {getSource} from '../sources/index.js';

const THUMB_WIDTH = 160;
const THUMB_HEIGHT = 90;
// Archive renders one row per enabled source, newest→oldest left-to-right,
// capped at this many thumbs per row. Determines the menu width via
// INFO_MAX_WIDTH below. Exported because refresh() caps its per-source
// fetch and carryover at the same number.
export const ARCHIVE_PER_SOURCE = 5;
const ARCHIVE_GRID_SPACING = 6;
// Title/attribution labels are pinned to the archive-grid width so a long
// title doesn't push the menu wider than the thumbnail strip below it.
const INFO_MAX_WIDTH = ARCHIVE_PER_SOURCE * THUMB_WIDTH + (ARCHIVE_PER_SOURCE - 1) * ARCHIVE_GRID_SPACING;
// Hero preview at the top of the menu shows the current wallpaper as a wide
// thumbnail. Width matches the archive grid so the menu has a consistent
// gutter; height is just under 16:9 to keep the menu manageable in size.
const HERO_WIDTH = INFO_MAX_WIDTH;
const HERO_HEIGHT = 240;

export const Indicator = GObject.registerClass(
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
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const toolbarBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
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
        this._archiveBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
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
        const pinned = this._pinButton.checked ? _('Pinned') : '';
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
                orientation: Clutter.Orientation.VERTICAL,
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

            const row = new St.BoxLayout({orientation: Clutter.Orientation.HORIZONTAL});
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
                    button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.SECONDARY,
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
