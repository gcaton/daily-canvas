// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Shared helpers for source modules. Providers must never touch GSettings or
// the extension's lifecycle directly — they receive everything they need
// through the args bag passed to fetchAvailable() and return canonical Entry
// objects from this module's makeEntry().

import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

// Aspect tolerance against the user's chosen resolution. 20% admits common
// DSLR aspects (3:2 = 1.5) and 16:10 (1.6) against a 16:9 (1.778) target,
// while still rejecting 4:3 (1.33) and portraits — those don't crop cleanly
// into a widescreen wallpaper even with picture-options=zoom.
export const ASPECT_TOLERANCE = 0.20;

// Resolution-string → {width, height}. Mirrors the gschema enum.
export const RESOLUTION_DIMS = {
    'UHD': {width: 3840, height: 2160},
    '1920x1200': {width: 1920, height: 1200},
    '1920x1080': {width: 1920, height: 1080},
    '1366x768': {width: 1366, height: 768},
    '1280x720': {width: 1280, height: 720},
    '1024x768': {width: 1024, height: 768},
};

export function resolutionDims(resolutionId) {
    return RESOLUTION_DIMS[resolutionId] ?? RESOLUTION_DIMS['UHD'];
}

// Reject entries that are smaller than the user's chosen resolution OR whose
// aspect ratio differs from the chosen aspect by more than ASPECT_TOLERANCE.
// Entries with unknown intrinsic dimensions return `true` (deferred check) —
// the orchestrator MUST verify dims on download via probeJpegDimensions.
export function matchesResolution(entry, targetW, targetH) {
    if (!entry.width || !entry.height)
        return true;
    if (entry.width < targetW || entry.height < targetH)
        return false;
    const targetRatio = targetW / targetH;
    const entryRatio = entry.width / entry.height;
    return Math.abs(entryRatio - targetRatio) / targetRatio <= ASPECT_TOLERANCE;
}

// Canonical Entry shape persisted to archive-cache and last-image-* keys.
// Use this constructor so a missing field surfaces as `undefined` here rather
// than as a JSON null in cache later.
export function makeEntry({
    source, sourceId, fetchedAt, startdate,
    title, attribution, attributionLink, licenseLabel,
    url, thumbUrl, width, height, path, thumbPath,
}) {
    return {
        source,
        sourceId,
        fetchedAt: fetchedAt ?? GLib.DateTime.new_now_local().format('%Y%m%d'),
        startdate: startdate ?? '',
        title: title ?? '',
        attribution: attribution ?? '',
        attributionLink: attributionLink ?? '',
        licenseLabel: licenseLabel ?? '',
        url,
        thumbUrl: thumbUrl ?? url,
        width: width ?? 0,
        height: height ?? 0,
        path: path ?? '',
        thumbPath: thumbPath ?? '',
    };
}

// Promise wrapper around Soup.Session.send_and_read_async with the supplied
// cancellable. Providers SHOULD use this rather than rolling their own.
export function sessionGet(session, message, cancellable) {
    return new Promise((resolve, reject) => {
        session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                if (message.get_status() !== Soup.Status.OK) {
                    reject(new Error(`HTTP ${message.get_status()} for ${message.get_uri().to_string()}`));
                    return;
                }
                resolve(bytes);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// Convenience: GET a URL and parse as JSON. Optional `headers` is a flat
// {name: value} map (used for Authorization on Unsplash/Pexels).
export async function fetchJson(session, url, cancellable, headers = {}) {
    const message = Soup.Message.new('GET', url);
    for (const [k, v] of Object.entries(headers))
        message.get_request_headers().append(k, v);
    const bytes = await sessionGet(session, message, cancellable);
    const decoder = new TextDecoder('utf-8');
    return JSON.parse(decoder.decode(bytes.get_data()));
}

// Inspect the leading bytes of a JPEG file to extract intrinsic dimensions
// without loading the full image. Used post-download to verify entries from
// providers that don't expose width/height in their metadata (APOD).
//
// Returns {width, height} or null on parse failure. Walks the JPEG segment
// stream until it hits an SOF marker (0xC0–0xC3, 0xC5–0xC7, 0xC9–0xCB,
// 0xCD–0xCF) which carries the dimensions in its payload.
export function probeJpegDimensions(path) {
    let bytes;
    try {
        const [ok, data] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        bytes = data;
    } catch (_e) {
        return null;
    }
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
        return null;

    let i = 2;
    while (i < bytes.length - 9) {
        if (bytes[i] !== 0xff) {
            i++;
            continue;
        }
        // Skip 0xff fill bytes.
        while (i < bytes.length && bytes[i] === 0xff)
            i++;
        if (i >= bytes.length)
            return null;
        const marker = bytes[i];
        i++;
        // Standalone markers (no payload).
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7))
            continue;
        if (i + 1 >= bytes.length)
            return null;
        const segLen = (bytes[i] << 8) | bytes[i + 1];
        // SOF0..SOF15, excluding DHT (0xc4), JPG (0xc8), DAC (0xcc).
        const isSOF = (marker >= 0xc0 && marker <= 0xcf)
            && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSOF) {
            // Payload: [Lf(2)][P(1)][Y(2)][X(2)][Nf(1)]...
            if (i + 7 >= bytes.length)
                return null;
            const height = (bytes[i + 3] << 8) | bytes[i + 4];
            const width = (bytes[i + 5] << 8) | bytes[i + 6];
            return {width, height};
        }
        i += segLen;
    }
    return null;
}
