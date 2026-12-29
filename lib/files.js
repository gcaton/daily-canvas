// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Async file and image helpers. The extension shares a thread with the
// compositor, so disk I/O and image decoding must not block it. Imports no
// toolkit (St/Clutter/Gtk/Adw).

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const ENUMERATE_BATCH = 100;

// Promise wrapper for a GIO-style start/finish pair. Used instead of
// Gio._promisify, which would patch prototypes shared with the whole shell.
function _call(start, finish) {
    return new Promise((resolve, reject) => {
        start((source, res) => {
            try {
                resolve(finish(source, res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function _openRead(path, cancellable) {
    const file = Gio.File.new_for_path(path);
    return _call(
        cb => file.read_async(GLib.PRIORITY_DEFAULT, cancellable, cb),
        (_s, res) => file.read_finish(res));
}

// Gio.FileInfo for each regular file in `dir`. A missing or unreadable folder
// yields []; cancellation throws.
export async function listFiles(dir, attributes, cancellable) {
    const file = Gio.File.new_for_path(dir);
    const out = [];
    try {
        const entries = await _call(
            cb => file.enumerate_children_async(`standard::name,standard::type,${attributes}`,
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, cb),
            (_s, res) => file.enumerate_children_finish(res));
        for (;;) {
            const batch = await _call(
                cb => entries.next_files_async(ENUMERATE_BATCH, GLib.PRIORITY_DEFAULT, cancellable, cb),
                (_s, res) => entries.next_files_finish(res));
            if (!batch.length)
                break;
            out.push(...batch.filter(i => i.get_file_type() === Gio.FileType.REGULAR));
        }
    } catch (_e) {
        cancellable?.set_error_if_cancelled();
    }
    return out;
}

// Best-effort unlink; resolves to whether the file was removed.
export async function deleteFile(path, cancellable) {
    const file = Gio.File.new_for_path(path);
    try {
        return await _call(
            cb => file.delete_async(GLib.PRIORITY_DEFAULT, cancellable, cb),
            (_s, res) => file.delete_finish(res));
    } catch (_e) {
        return false;
    }
}

// Atomic: the target only appears once fully written.
export function writeBytes(path, bytes, cancellable) {
    const file = Gio.File.new_for_path(path);
    return _call(
        cb => file.replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, cb),
        (_s, res) => file.replace_contents_finish(res));
}

// Modification time in epoch seconds, or 0 when the file can't be read.
export async function modifiedTime(path, cancellable) {
    const file = Gio.File.new_for_path(path);
    try {
        const info = await _call(
            cb => file.query_info_async('time::modified', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, cancellable, cb),
            (_s, res) => file.query_info_finish(res));
        return info.get_modification_date_time()?.to_unix() ?? 0;
    } catch (_e) {
        cancellable?.set_error_if_cancelled();
        return 0;
    }
}

// Intrinsic {width, height} read from the image header, or null when the file
// is not a readable image.
export async function imageDimensions(path, cancellable) {
    try {
        const [format, width, height] = await _call(
            cb => GdkPixbuf.Pixbuf.get_file_info_async(path, cancellable, cb),
            (_s, res) => GdkPixbuf.Pixbuf.get_file_info_finish(res));
        return format && width && height ? {width, height} : null;
    } catch (_e) {
        cancellable?.set_error_if_cancelled();
        return null;
    }
}

// Decode an image scaled to fit width x height, preserving aspect.
export async function loadScaled(path, width, height, cancellable) {
    const stream = await _openRead(path, cancellable);
    try {
        return await _call(
            cb => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, width, height, true, cancellable, cb),
            (_s, res) => GdkPixbuf.Pixbuf.new_from_stream_finish(res));
    } finally {
        stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
    }
}

export async function saveJpeg(pixbuf, path, cancellable) {
    const memory = Gio.MemoryOutputStream.new_resizable();
    await _call(
        cb => pixbuf.save_to_streamv_async(memory, 'jpeg', ['quality'], ['85'], cancellable, cb),
        (_s, res) => GdkPixbuf.Pixbuf.save_to_stream_finish(res));
    memory.close(null);
    await writeBytes(path, memory.steal_as_bytes(), cancellable);
}

// Never overwrites: rejects if `to` exists.
export function copyFile(from, to, cancellable) {
    const file = Gio.File.new_for_path(from);
    return _call(
        cb => file.copy_async(Gio.File.new_for_path(to), Gio.FileCopyFlags.NONE,
            GLib.PRIORITY_DEFAULT, cancellable, null, cb),
        (_s, res) => file.copy_finish(res));
}
