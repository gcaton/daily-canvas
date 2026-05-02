// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MARKETS = [
    ['auto', null],
    ['en-US', 'English – United States'],
    ['en-GB', 'English – United Kingdom'],
    ['en-CA', 'English – Canada'],
    ['en-AU', 'English – Australia'],
    ['en-IN', 'English – India'],
    ['de-DE', 'Deutsch – Deutschland'],
    ['fr-FR', 'Français – France'],
    ['fr-CA', 'Français – Canada'],
    ['es-ES', 'Español – España'],
    ['es-MX', 'Español – México'],
    ['it-IT', 'Italiano – Italia'],
    ['nl-NL', 'Nederlands – Nederland'],
    ['pt-BR', 'Português – Brasil'],
    ['ja-JP', '日本語 – 日本'],
    ['zh-CN', '中文 – 中国'],
    ['ko-KR', '한국어 – 대한민국'],
    ['ru-RU', 'Русский – Россия'],
];

const RESOLUTIONS = ['UHD', '1920x1200', '1920x1080', '1366x768', '1280x720', '1024x768'];

// Mirrors extension.js: Bing's HPImageArchive returns the literal "Info" for
// every entry, so derive the real caption from copyright by stripping the
// trailing "(© Photographer/Agency)" credit.
function displayTitle(rawTitle, copyright) {
    if (rawTitle && rawTitle !== 'Info')
        return rawTitle;
    const stripped = (copyright || '').replace(/\s*\([^()]*©[^()]*\)\s*$/, '').trim();
    return stripped || rawTitle || '';
}

export default class BingWallpaperPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-desktop-wallpaper-symbolic',
        });
        window.add(page);

        const sourceGroup = new Adw.PreferencesGroup({title: _('Source')});
        page.add(sourceGroup);

        const marketRow = new Adw.ComboRow({
            title: _('Market / Region'),
            subtitle: _('Bing publishes a different image per market.'),
        });
        const marketModel = new Gtk.StringList();
        MARKETS.forEach(([id, label]) => marketModel.append(label ?? (id === 'auto' ? _('Automatic (system locale)') : id)));
        marketRow.set_model(marketModel);
        marketRow.set_selected(this._indexOf(MARKETS.map(m => m[0]), settings.get_string('market')));
        marketRow.connect('notify::selected', () => {
            const idx = marketRow.get_selected();
            if (idx >= 0)
                settings.set_string('market', MARKETS[idx][0]);
        });
        sourceGroup.add(marketRow);

        const resolutionRow = new Adw.ComboRow({
            title: _('Resolution'),
            subtitle: _('UHD recommended; falls back to original if unavailable.'),
        });
        const resModel = new Gtk.StringList();
        RESOLUTIONS.forEach(r => resModel.append(r));
        resolutionRow.set_model(resModel);
        resolutionRow.set_selected(this._indexOf(RESOLUTIONS, settings.get_string('resolution')));
        resolutionRow.connect('notify::selected', () => {
            const idx = resolutionRow.get_selected();
            if (idx >= 0)
                settings.set_string('resolution', RESOLUTIONS[idx]);
        });
        sourceGroup.add(resolutionRow);

        const wallpaperGroup = new Adw.PreferencesGroup({title: _('Wallpaper')});
        page.add(wallpaperGroup);

        const darkRow = new Adw.SwitchRow({
            title: _('Apply to dark style'),
            subtitle: _('Also set picture-uri-dark on the desktop background.'),
        });
        settings.bind('set-dark-wallpaper', darkRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(darkRow);

        const lockRow = new Adw.SwitchRow({
            title: _('Apply to lock screen'),
            subtitle: _('Update org.gnome.desktop.screensaver as well.'),
        });
        settings.bind('set-lock-screen', lockRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(lockRow);

        const accentRow = new Adw.SwitchRow({
            title: _('Match accent colour'),
            subtitle: _('Pick the closest GNOME named accent from the dominant hue of the image. Requires GNOME 47+.'),
        });
        settings.bind('set-accent-color', accentRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(accentRow);

        const notifyRow = new Adw.SwitchRow({
            title: _('Notify on new image'),
            subtitle: _('Show a notification when the daily wallpaper changes.'),
        });
        settings.bind('notify-on-new-image', notifyRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(notifyRow);

        const archiveRow = new Adw.SpinRow({
            title: _('Archive days'),
            subtitle: _('Number of past Bing images to keep available in the menu (max 8).'),
            adjustment: new Gtk.Adjustment({lower: 1, upper: 8, step_increment: 1, page_increment: 1}),
        });
        settings.bind('archive-days', archiveRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(archiveRow);

        const folderRow = new Adw.EntryRow({title: _('Download folder')});
        folderRow.set_show_apply_button(true);
        folderRow.set_text(settings.get_string('download-folder'));
        folderRow.connect('apply', () => settings.set_string('download-folder', folderRow.get_text()));
        const defaultFolder = GLib.build_filenamev([GLib.get_user_data_dir(), 'backgrounds', 'bing-wallpaper']);
        folderRow.set_tooltip_text(_('Leave empty to use %s').format(defaultFolder));
        wallpaperGroup.add(folderRow);

        const statusGroup = new Adw.PreferencesGroup({title: _('Status')});
        page.add(statusGroup);

        const lastDate = new Adw.ActionRow({title: _('Last update')});
        const refreshDate = () => lastDate.set_subtitle(this._formatDate(settings.get_string('last-update-date')) || _('Never'));
        refreshDate();
        const dateHandler = settings.connect('changed::last-update-date', refreshDate);
        statusGroup.add(lastDate);

        const lastTitle = new Adw.ActionRow({title: _('Current image')});
        const refreshTitle = () => {
            const t = displayTitle(
                settings.get_string('last-image-title'),
                settings.get_string('last-image-copyright'));
            lastTitle.set_subtitle(t || _('—'));
        };
        refreshTitle();
        const titleHandler = settings.connect('changed::last-image-title', refreshTitle);
        const copyrightHandler = settings.connect('changed::last-image-copyright', refreshTitle);
        statusGroup.add(lastTitle);

        window.connect('close-request', () => {
            settings.disconnect(dateHandler);
            settings.disconnect(titleHandler);
            settings.disconnect(copyrightHandler);
        });
    }

    _formatDate(yyyymmdd) {
        if (!yyyymmdd || yyyymmdd.length !== 8)
            return yyyymmdd || '';
        const y = parseInt(yyyymmdd.slice(0, 4), 10);
        const m = parseInt(yyyymmdd.slice(4, 6), 10);
        const d = parseInt(yyyymmdd.slice(6, 8), 10);
        if (!y || !m || !d)
            return yyyymmdd;
        const date = new Date(y, m - 1, d);
        return date.toLocaleDateString();
    }

    _indexOf(values, target) {
        const i = values.indexOf(target);
        return i < 0 ? 0 : i;
    }
}
