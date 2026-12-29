// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Test driver, loaded by tests/smoke.sh as a second extension in a headless
// shell. Prints `SMOKE PASS|FAIL <name>` lines and a final `SMOKE DONE`.
// Needs no internet: images come from a local folder and a loopback server,
// and provider replies are canned.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'daily-canvas@gcaton.github.com';
const ENABLED = 1;
const HOME = GLib.get_home_dir();

const say = msg => console.log(`SMOKE ${msg}`);
const check = (name, ok, detail = '') => say(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
async function until(cond, ms = 10000) {
    for (let t = 0; t < ms && !cond(); t += 50)
        await sleep(50);
    return !!cond();
}
const exists = path => GLib.file_test(path, GLib.FileTest.EXISTS);
const lookup = () => Main.extensionManager.lookup(UUID);
const notifications = () => Main.messageTray.getSources()
    .reduce((n, s) => n + s.notifications.length, 0);

function makeImage(path, rgba, width = 1920, height = 1080) {
    const pix = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
    pix.fill(rgba);
    pix.savev(path, 'png', [], []);
}

// Stands in for Soup.Session: answers every request with `body`.
function stubSession(body, requests) {
    return {
        send_and_read_async(message, _prio, _cancellable, cb) {
            requests.push(message);
            message.get_status = () => Soup.Status.OK;
            cb(this, null);
        },
        send_and_read_finish: () => new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))),
    };
}

async function testProviders(dir) {
    const load = name => import(`file://${dir}/sources/${name}.js`);
    const apod = await load('apod');
    const day = (date, extra = {}) => ({
        date, media_type: 'image', title: date, url: 'https://x/s.jpg', hdurl: 'https://x/l.jpg', ...extra,
    });
    let requests = [];
    const entries = await apod.fetchAvailable({
        count: 3, session: stubSession([
            day('2026-01-01'), day('2026-01-02'), day('2026-01-03', {media_type: 'video'}),
        ], requests),
    });
    check('apod returns newest image first',
        entries.map(e => e.startdate).join() === '20260102,20260101');
    check('apod asks for a date range', /start_date=\d{4}-\d\d-\d\d&/.test(requests[0].get_uri().to_string()));

    const unsplash = await load('unsplash');
    requests = [];
    const location = 'https://api.unsplash.com/photos/a/download?ixid=abc';
    const session = stubSession([{
        id: 'a', width: 4000, height: 2250, urls: {full: 'https://x/a'}, links: {download_location: location},
    }], requests);
    const [entry] = await unsplash.fetchAvailable({apiKey: 'k', count: 1, session});
    await unsplash.reportUse({entry, apiKey: 'k', session});
    check('unsplash use is reported',
        requests[1]?.get_uri().to_string() === location
        && requests[1].get_request_headers().get_one('Authorization') === 'Client-ID k');
    await unsplash.reportUse({
        entry: {...entry, downloadLocation: 'https://evil.example/'}, apiKey: 'k', session,
    });
    check('unsplash key stays on its own host', requests.length === 2);
}

async function run() {
    const pics = `${HOME}/pics`;
    GLib.mkdir_with_parents(pics, 0o755);
    for (let i = 0; i < 8; i++)
        makeImage(`${pics}/${i}.png`, 0xc02020ff + i * 0x100);

    const ext = () => lookup().stateObj;
    const idle = () => until(() => !ext()._busy);
    if (!await until(() => lookup()?.state === ENABLED)) {
        check('extension enabled', false, `state=${lookup()?.state} ${lookup()?.error ?? ''}`);
        return;
    }
    check('extension enabled', true);
    // Drop the startup refresh: it would race with the refreshes made here.
    if (ext()._initialTimeoutId) {
        GLib.source_remove(ext()._initialTimeoutId);
        ext()._initialTimeoutId = null;
    }
    await idle();
    await testProviders(lookup().path);

    const settings = ext()._settings;
    const get = key => settings.get_string(key);
    settings.set_string('resolution', '1920x1080');
    settings.set_string('local-folder', pics);
    settings.set_boolean('set-accent-color', true);
    settings.set_strv('enabled-sources', ['local']);
    await until(() => !ext()._busy && ext()._settings);
    await ext().refresh(true);

    const background = new Gio.Settings({schema: 'org.gnome.desktop.background'});
    check('wallpaper applied', get('last-image-path').startsWith(pics)
        && background.get_string('picture-uri').endsWith(get('last-image-path')));
    const cache = JSON.parse(get('archive-cache'));
    check('local thumbnails created', cache.length > 0
        && cache.every(e => e.thumbPath.endsWith('.jpg') && exists(e.thumbPath)));
    const iface = new Gio.Settings({schema: 'org.gnome.desktop.interface'});
    check('accent colour matched', await until(() => iface.get_string('accent-color') === 'red', 3000),
        iface.get_string('accent-color'));

    const indicator = Main.panel.statusArea[UUID];
    Main.overview.hide();
    indicator.menu.open();
    await sleep(400);
    const row = indicator._archiveBox.get_first_child()?.get_last_child();
    check('menu lays out', indicator.menu.actor.height > 300 && row?.get_n_children() === 5
        && row.get_first_child().width > 100);
    indicator.menu.close();

    const picked = get('last-image-path');
    for (let i = 0; i < 4; i++)
        await ext().refresh(false);
    check('same-day checks keep the wallpaper', get('last-image-path') === picked);

    settings.set_boolean('notify-on-new-image', true);
    settings.set_string('last-image-title', 'previous');
    settings.set_string('last-refresh-date', '20200101');
    let before = notifications();
    // Forced so that it also works without a network.
    await ext().refresh(true);
    check('new image notifies', notifications() > before);
    settings.set_boolean('notify-on-new-image', false);

    await ext().saveCurrentImageToPictures();
    const saved = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) ?? `${HOME}/Pictures`;
    const names = [...Gio.File.new_for_path(saved).enumerate_children('standard::name', 0, null)]
        .map(i => i.get_name());
    check('copy saved to Pictures', names.some(n => n.startsWith('daily-local-')));

    const server = new Soup.Server();
    const [, png] = GLib.file_get_contents(`${pics}/0.png`);
    server.add_handler('/ok.png', (_s, msg) => {
        msg.set_status(200, null);
        msg.set_response('image/png', Soup.MemoryUse.COPY, png);
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const base = server.get_uris()[0].to_string();
    const download = `${HOME}/dl/ok.png`;
    await ext()._applyArchiveEntry({source: 'bing', url: `${base}ok.png`, path: download, title: 't'});
    check('missing archive image downloads', exists(download) && get('last-image-path') === download);
    server.disconnect();

    const name = url => ext()._safeFilename({source: 'bing', startdate: '20260101'}, url);
    check('bing filenames are unique per resolution',
        name('https://b/th?id=OHR.A_UHD.jpg') !== name('https://b/th?id=OHR.A_1366x768.jpg'));

    // The extension manager applies both of these asynchronously.
    const disable = async () => {
        Main.extensionManager.disableExtension(UUID);
        await until(() => lookup().state !== ENABLED);
    };
    const enable = async () => {
        Main.extensionManager.enableExtension(UUID);
        await until(() => lookup().state === ENABLED);
    };
    before = notifications();
    for (const delay of [0, 5, 20, 60]) {
        const old = ext();
        const pending = old.refresh(true);
        await sleep(delay);
        await disable();
        await pending;
        await enable();
    }
    // A cancel during the retry wait once deadlocked the whole shell.
    const waiting = ext()._withRetry(() => Promise.reject(new Error('offline')), ext()._cancellable)
        .catch(() => {});
    await sleep(50);
    await disable();
    await waiting;
    await enable();
    await idle();
    check('disable mid-refresh is clean', lookup().state === ENABLED && notifications() === before,
        `state=${lookup().state} notifications=${before}->${notifications()}`);

    ext().openPreferences();
    const prefs = () => global.get_window_actors().map(a => a.meta_window)
        .find(w => w.title === 'Daily Canvas');
    check('preferences window opens', await until(prefs, 10000));
    prefs()?.delete(global.get_current_time());
}

let started = false;

export default class {
    enable() {
        // The shell re-enables later extensions when an earlier one toggles.
        if (started)
            return;
        started = true;
        run().catch(e => check('driver', false, `${e}\n${e.stack}`)).finally(() => say('DONE'));
    }

    disable() {}
}
