// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Runs in gnome-shell-extension-prefs, NOT in the shell. Cannot import from
// extension.js or use any shell internals — communication is solely through
// GSettings keys.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const RESOLUTIONS = ['UHD', '1920x1200', '1920x1080', '1366x768', '1280x720', '1024x768'];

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

// Source descriptors mirror the extension's source registry. Kept here as a
// flat constant so prefs.js doesn't have to import the source modules — it
// runs in a separate process.
const SOURCE_DEFS = [
    {id: 'bing',      name: 'Bing',                apiKeyKey: null,                 keyHelp: ''},
    {id: 'apod',      name: 'NASA APOD',           apiKeyKey: 'nasa-api-key',
        keyHelp: 'Optional. Without a key, falls back to DEMO_KEY (heavily rate-limited). Get a free key at https://api.nasa.gov.'},
    {id: 'unsplash',  name: 'Unsplash',            apiKeyKey: 'unsplash-api-key',
        keyHelp: 'Required. Create an application at https://unsplash.com/developers and paste the Access Key here.'},
    {id: 'pexels',    name: 'Pexels',              apiKeyKey: 'pexels-api-key',
        keyHelp: 'Required. Get a free key at https://www.pexels.com/api/.'},
    {id: 'wikimedia', name: 'Wikimedia Commons',   apiKeyKey: null,                 keyHelp: ''},
];

export default class DailyCanvasPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._handlerIds = [];

        this._buildSourcesPage(window, settings);
        this._buildImagePage(window, settings);
        this._buildArchivePage(window, settings);
        this._buildStatusPage(window, settings);

        window.connect('close-request', () => {
            for (const id of this._handlerIds)
                settings.disconnect(id);
            this._handlerIds = [];
        });
    }

    _buildSourcesPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Sources'),
            icon_name: 'application-rss+xml-symbolic',
        });
        window.add(page);

        const intro = new Adw.PreferencesGroup({
            title: _('Photo sources'),
            description: _('Toggle the sources you want in the daily rotation. Each enabled day picks a different source in cycle order. Some sources require a free API key.'),
        });
        page.add(intro);

        for (const def of SOURCE_DEFS)
            this._addSourceRow(intro, settings, def);
    }

    _addSourceRow(group, settings, def) {
        const row = new Adw.SwitchRow({
            title: def.name,
            subtitle: def.apiKeyKey
                ? _('Requires an API key (set below).')
                : _('No API key required.'),
        });
        // Two-way bind enabled-sources membership ↔ switch.
        const initiallyOn = settings.get_strv('enabled-sources').includes(def.id);
        row.set_active(initiallyOn);
        row.connect('notify::active', () => {
            const enabled = settings.get_strv('enabled-sources');
            const has = enabled.includes(def.id);
            if (row.get_active() && !has)
                settings.set_strv('enabled-sources', [...enabled, def.id]);
            else if (!row.get_active() && has)
                settings.set_strv('enabled-sources', enabled.filter(s => s !== def.id));
        });
        // Reflect external changes (e.g. another prefs window or a purge).
        const handler = settings.connect('changed::enabled-sources', () => {
            const wantOn = settings.get_strv('enabled-sources').includes(def.id);
            if (row.get_active() !== wantOn)
                row.set_active(wantOn);
        });
        this._handlerIds.push(handler);
        group.add(row);

        if (def.apiKeyKey) {
            const keyRow = new Adw.PasswordEntryRow({title: _('%s API key').format(def.name)});
            keyRow.set_text(settings.get_string(def.apiKeyKey));
            keyRow.set_show_apply_button(true);
            keyRow.connect('apply', () => settings.set_string(def.apiKeyKey, keyRow.get_text()));
            keyRow.set_tooltip_text(def.keyHelp);
            group.add(keyRow);
        }
    }

    _buildImagePage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Image'),
            icon_name: 'preferences-desktop-wallpaper-symbolic',
        });
        window.add(page);

        const resGroup = new Adw.PreferencesGroup({
            title: _('Resolution'),
            description: _('Sources whose images do not match this resolution (or come close in aspect) are skipped.'),
        });
        page.add(resGroup);

        const resolutionRow = new Adw.ComboRow({title: _('Preferred resolution')});
        const resModel = new Gtk.StringList();
        RESOLUTIONS.forEach(r => resModel.append(r));
        resolutionRow.set_model(resModel);
        resolutionRow.set_selected(this._indexOf(RESOLUTIONS, settings.get_string('resolution')));
        resolutionRow.connect('notify::selected', () => {
            const idx = resolutionRow.get_selected();
            if (idx >= 0)
                settings.set_string('resolution', RESOLUTIONS[idx]);
        });
        resGroup.add(resolutionRow);

        const wallpaperGroup = new Adw.PreferencesGroup({title: _('Apply to')});
        page.add(wallpaperGroup);

        const darkRow = new Adw.SwitchRow({
            title: _('Dark style'),
            subtitle: _('Also set picture-uri-dark on the desktop background.'),
        });
        settings.bind('set-dark-wallpaper', darkRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(darkRow);

        const lockRow = new Adw.SwitchRow({
            title: _('Lock screen'),
            subtitle: _('Update org.gnome.desktop.screensaver as well.'),
        });
        settings.bind('set-lock-screen', lockRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(lockRow);

        const accentRow = new Adw.SwitchRow({
            title: _('Match accent colour'),
            subtitle: _('Pick the closest GNOME named accent from the dominant hue. Requires GNOME 47+.'),
        });
        settings.bind('set-accent-color', accentRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(accentRow);

        const notifyRow = new Adw.SwitchRow({
            title: _('Notify on new image'),
            subtitle: _('Show a notification when the daily wallpaper changes.'),
        });
        settings.bind('notify-on-new-image', notifyRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        wallpaperGroup.add(notifyRow);

        // Bing-specific. Sensitive only when Bing is in enabled-sources, so
        // users not using Bing aren't distracted by the market dropdown.
        const bingGroup = new Adw.PreferencesGroup({
            title: _('Bing options'),
            description: _('Bing publishes a different image per market.'),
        });
        page.add(bingGroup);

        const marketRow = new Adw.ComboRow({title: _('Bing market / region')});
        const marketModel = new Gtk.StringList();
        MARKETS.forEach(([id, label]) =>
            marketModel.append(label ?? (id === 'auto' ? _('Automatic (system locale)') : id)));
        marketRow.set_model(marketModel);
        marketRow.set_selected(this._indexOf(MARKETS.map(m => m[0]), settings.get_string('bing-market')));
        marketRow.connect('notify::selected', () => {
            const idx = marketRow.get_selected();
            if (idx >= 0)
                settings.set_string('bing-market', MARKETS[idx][0]);
        });
        bingGroup.add(marketRow);

        const updateBingSensitive = () => {
            const on = settings.get_strv('enabled-sources').includes('bing');
            bingGroup.set_sensitive(on);
        };
        updateBingSensitive();
        this._handlerIds.push(settings.connect('changed::enabled-sources', updateBingSensitive));
    }

    _buildArchivePage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Archive'),
            icon_name: 'document-open-recent-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({title: _('Archive')});
        page.add(group);

        const archiveRow = new Adw.SpinRow({
            title: _('Archive entries'),
            subtitle: _('Maximum images kept across all enabled sources (1–30).'),
            adjustment: new Gtk.Adjustment({lower: 1, upper: 30, step_increment: 1, page_increment: 5}),
        });
        settings.bind('archive-days', archiveRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(archiveRow);

        const folderRow = new Adw.EntryRow({title: _('Download folder')});
        folderRow.set_show_apply_button(true);
        folderRow.set_text(settings.get_string('download-folder'));
        folderRow.connect('apply', () => settings.set_string('download-folder', folderRow.get_text()));
        const defaultFolder = GLib.build_filenamev([GLib.get_user_data_dir(), 'backgrounds', 'daily-canvas']);
        folderRow.set_tooltip_text(_('Leave empty to use %s').format(defaultFolder));
        group.add(folderRow);
    }

    _buildStatusPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Status'),
            icon_name: 'dialog-information-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({title: _('Current image')});
        page.add(group);

        const lastDate = new Adw.ActionRow({title: _('Last update')});
        const refreshDate = () => lastDate.set_subtitle(
            this._formatDate(settings.get_string('last-update-date')) || _('Never'));
        refreshDate();
        this._handlerIds.push(settings.connect('changed::last-update-date', refreshDate));
        group.add(lastDate);

        const lastTitle = new Adw.ActionRow({title: _('Title')});
        const refreshTitle = () => lastTitle.set_subtitle(settings.get_string('last-image-title') || _('—'));
        refreshTitle();
        this._handlerIds.push(settings.connect('changed::last-image-title', refreshTitle));
        group.add(lastTitle);

        const lastSource = new Adw.ActionRow({title: _('Source')});
        const refreshSource = () => {
            const id = settings.get_string('last-image-source');
            const def = SOURCE_DEFS.find(d => d.id === id);
            lastSource.set_subtitle(def?.name || id || _('—'));
        };
        refreshSource();
        this._handlerIds.push(settings.connect('changed::last-image-source', refreshSource));
        group.add(lastSource);

        const lastAttribution = new Adw.ActionRow({title: _('Attribution')});
        const refreshAttribution = () => lastAttribution.set_subtitle(
            settings.get_string('last-image-attribution') || _('—'));
        refreshAttribution();
        this._handlerIds.push(settings.connect('changed::last-image-attribution', refreshAttribution));
        group.add(lastAttribution);

        const lastLicense = new Adw.ActionRow({title: _('License')});
        const refreshLicense = () => lastLicense.set_subtitle(
            settings.get_string('last-image-license') || _('—'));
        refreshLicense();
        this._handlerIds.push(settings.connect('changed::last-image-license', refreshLicense));
        group.add(lastLicense);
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
