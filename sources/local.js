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

import {imageDimensions, listFiles, loadScaled, modifiedTime, saveJpeg} from '../lib/files.js';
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

async function _enumeratePicturePaths(folder, cancellable) {
    const infos = await listFiles(folder, 'standard::name', cancellable);
    return infos
        .map(info => info.get_name())
        .filter(name => {
            const dot = name.lastIndexOf('.');
            return dot >= 0 && SUPPORTED_EXTS.has(name.slice(dot).toLowerCase());
        })
        .map(name => GLib.build_filenamev([folder, name]));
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

// Generate (or reuse) a small JPEG thumbnail for the archive grid. Returns
// the source path on any failure so the grid still has something to render.
async function _ensureThumbnail(srcPath, cancellable) {
    const cacheDir = _thumbCacheDir();
    const thumbPath = GLib.build_filenamev([cacheDir, `${_thumbKey(srcPath)}.jpg`]);
    const srcMtime = await modifiedTime(srcPath, cancellable);
    const thumbMtime = await modifiedTime(thumbPath, cancellable);
    if (thumbMtime && thumbMtime >= srcMtime)
        return thumbPath;
    try {
        const pix = await loadScaled(srcPath, THUMB_WIDTH, THUMB_HEIGHT, cancellable);
        await saveJpeg(pix, thumbPath, cancellable);
        return thumbPath;
    } catch (e) {
        cancellable?.set_error_if_cancelled();
        log(`[daily-canvas/local] thumb generation failed for ${srcPath}: ${e.message}`);
        return srcPath;
    }
}

export async function fetchAvailable({localFolder, count, signal}) {
    if (!localFolder)
        return [];
    const all = await _enumeratePicturePaths(localFolder, signal);
    if (!all.length) {
        log(`[daily-canvas/local] no supported images found in ${localFolder}`);
        return [];
    }

    _shuffle(all);
    const target = Math.max(1, count | 0 || 1);
    const picked = all.slice(0, target);
    const today = GLib.DateTime.new_now_local().format('%Y%m%d');

    const entries = [];
    for (const path of picked) {
        const dims = await imageDimensions(path, signal);
        const fileName = path.split('/').pop();
        const thumbPath = await _ensureThumbnail(path, signal);
        entries.push(makeEntry({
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
        }));
    }
    return entries;
}
