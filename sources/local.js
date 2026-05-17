// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Local-folder provider. Picks `count` random images from the folder the user
// configured in `local-folder`. No network, no API key. Unlike the remote
// providers the entries returned here already carry final on-disk `path` and
// `thumbPath` values — extension.js preserves those so the orchestrator's
// usual download-to-cache flow is bypassed and we never touch the user's
// originals. Thumbnails are generated into the user cache dir on demand so
// the archive grid doesn't have to render full-resolution images.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';

import {makeEntry} from './common.js';

// GdkPixbuf decodes all of these out of the box; HEIC/RAW are intentionally
// excluded because they need a loader the shell doesn't ship with.
const SUPPORTED_EXTS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff',
]);

// Archive-grid thumb dimensions; matches the 320px thumbs the remote
// providers serve so the grid renders consistently.
const THUMB_WIDTH = 320;
const THUMB_HEIGHT = 180;

export const id = 'local';
export const name = 'Local folder';
export const requiresApiKey = false;
export const attributionRequired = false;
export const archiveSupported = true;
// The orchestrator's purge / prune routines must NEVER unlink files this
// source returns — those paths point at the user's own pictures, not into
// our managed download dir. Other sources omit this flag (default true).
export const ownsFiles = false;

function _enumeratePicturePaths(folder) {
    const out = [];
    let dirHandle;
    try {
        dirHandle = Gio.File.new_for_path(folder).enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
    } catch (_e) {
        return out;
    }
    try {
        let info;
        while ((info = dirHandle.next_file(null)) !== null) {
            if (info.get_file_type() !== Gio.FileType.REGULAR)
                continue;
            const name = info.get_name();
            const dot = name.lastIndexOf('.');
            if (dot < 0)
                continue;
            const ext = name.slice(dot).toLowerCase();
            if (!SUPPORTED_EXTS.has(ext))
                continue;
            out.push(GLib.build_filenamev([folder, name]));
        }
    } finally {
        dirHandle.close(null);
    }
    return out;
}

// Fisher–Yates in place; cheap enough at any folder size we'd realistically
// see and keeps the picked subset uniformly random.
function _shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// GdkPixbuf reads enough of the file header to report intrinsic size without
// fully decoding the image. Used so the orchestrator's resolution check can
// reject undersized / portrait local images before they'd be applied.
function _probeDims(path) {
    try {
        const [format, width, height] = GdkPixbuf.Pixbuf.get_file_info(path);
        if (format && width && height)
            return {width, height};
    } catch (_e) {
        // unreadable / unsupported; orchestrator will skip on missing dims
    }
    return null;
}

function _thumbCacheDir() {
    const dir = GLib.build_filenamev([
        GLib.get_user_cache_dir(),
        'daily-canvas',
        'local-thumbs',
    ]);
    GLib.mkdir_with_parents(dir, 0o755);
    return dir;
}

// Hash the source path so two identically-named files in different folders
// don't collide, and to keep the cache filename a fixed length regardless of
// how deep the source path is.
function _thumbKey(srcPath) {
    const checksum = GLib.Checksum.new(GLib.ChecksumType.MD5);
    checksum.update(new TextEncoder().encode(srcPath));
    return checksum.get_string();
}

function _mtimeOrZero(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info(
            'time::modified',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        return info.get_modification_date_time()?.to_unix() ?? 0;
    } catch (_e) {
        return 0;
    }
}

// Generate (or reuse) a small JPEG thumbnail for the archive grid. Returns
// the source path on any failure so the grid still has something to render.
function _ensureThumbnail(srcPath) {
    const cacheDir = _thumbCacheDir();
    const thumbPath = GLib.build_filenamev([cacheDir, `${_thumbKey(srcPath)}.jpg`]);
    const srcMtime = _mtimeOrZero(srcPath);
    const thumbMtime = _mtimeOrZero(thumbPath);
    if (thumbMtime && thumbMtime >= srcMtime)
        return thumbPath;
    try {
        const pix = GdkPixbuf.Pixbuf.new_from_file_at_scale(
            srcPath, THUMB_WIDTH, THUMB_HEIGHT, true);
        pix.savev(thumbPath, 'jpeg', ['quality'], ['85']);
        return thumbPath;
    } catch (e) {
        log(`[daily-canvas/local] thumb generation failed for ${srcPath}: ${e.message}`);
        return srcPath;
    }
}

export async function fetchAvailable({localFolder, count}) {
    if (!localFolder)
        return [];
    const all = _enumeratePicturePaths(localFolder);
    if (!all.length) {
        log(`[daily-canvas/local] no supported images found in ${localFolder}`);
        return [];
    }

    _shuffle(all);
    const target = Math.max(1, count | 0 || 1);
    const picked = all.slice(0, target);
    const today = GLib.DateTime.new_now_local().format('%Y%m%d');

    return picked.map(path => {
        const dims = _probeDims(path);
        const fileName = path.split('/').pop();
        const thumbPath = _ensureThumbnail(path);
        return makeEntry({
            source: id,
            sourceId: fileName,
            startdate: today,
            title: fileName,
            attribution: '',
            // Link points at the on-disk file so the menu's "Open source page"
            // action launches the user's image viewer for local entries.
            attributionLink: Gio.File.new_for_path(path).get_uri(),
            licenseLabel: '',
            url: Gio.File.new_for_path(path).get_uri(),
            thumbUrl: Gio.File.new_for_path(thumbPath).get_uri(),
            width: dims?.width ?? 0,
            height: dims?.height ?? 0,
            // Setting these two short-circuits the orchestrator's path
            // rewrite, so the local original is used directly as wallpaper
            // and never copied into the daily-canvas download dir.
            path,
            thumbPath,
        });
    });
}
