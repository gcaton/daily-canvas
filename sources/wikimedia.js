// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Wikimedia Commons Picture of the Day. Two-step fetch:
//   1. Expand `Template:Potd/YYYY-MM-DD` to get the file basename for that day.
//   2. Query imageinfo on `File:<basename>` for url, dims, mime, and license
//      metadata. The thumburl returned by `iiurlwidth` is what we display in
//      the archive grid; `url` is the original we apply as wallpaper.
//
// No API key. Walks back day-by-day until we have `count` distinct images so
// portraits/squares (which the orchestrator filters by aspect) don't starve
// the archive grid.

import GLib from 'gi://GLib';

import {fetchJson, makeEntry, resolutionDims} from './common.js';

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
// Cap the day-walk: don't make more than this many round-trips per fetch even
// if some days are videos / unmatched aspect / templated text.
const MAX_DAY_LOOKUPS = 30;
// Small thumb width for the archive grid. We request this via iiurlwidth and
// synthesize a wallpaper-sized URL by string-replacement in the returned
// thumb URL (MediaWiki's thumb URL pattern is stable).
const THUMB_WIDTH = 320;

function _yyyymmdd(dateTime) {
    return dateTime.format('%Y-%m-%d');
}

function _stripHtml(s) {
    return (s || '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

// Artwork titles carry Wikidata QuickStatements after the readable part, e.g.
// `The Night Watch title QS:P1476,en:"…"label QS:Len,"…"`.
function _stripQuickStatements(s) {
    return s.replace(/\s*\b(?:title|label) QS:.*$/s, '');
}

async function _expandPotdTemplate(session, signal, isoDate) {
    const url = `${COMMONS_API}?action=expandtemplates&format=json&prop=wikitext&text=${encodeURIComponent(`{{Potd/${isoDate}}}`)}`;
    const data = await fetchJson(session, url, signal);
    const wikitext = data?.expandtemplates?.wikitext?.trim() ?? '';
    // Some POTD templates wrap the filename in [[File:…]] or include a caption
    // after a pipe. Strip those defensively.
    const fileMatch = wikitext.match(/(?:File:)?([^|\]]+)/);
    return fileMatch ? fileMatch[1].trim() : '';
}

function _qs(params) {
    return Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
}

async function _imageinfo(session, signal, fileName, thumbWidth) {
    const qs = _qs({
        action: 'query',
        format: 'json',
        titles: `File:${fileName}`,
        prop: 'imageinfo',
        iiprop: 'url|size|mime|extmetadata',
        iiurlwidth: String(thumbWidth),
    });
    const data = await fetchJson(session, `${COMMONS_API}?${qs}`, signal);
    const pages = data?.query?.pages ?? {};
    const page = Object.values(pages)[0];
    return page?.imageinfo?.[0] ?? null;
}

// MediaWiki's thumb URL pattern is `…/thumb/X/XY/File.jpg/{N}px-File.jpg`.
// Replace {N} with `targetWidth` to derive a wallpaper-sized URL from a
// small-thumb URL without a second API round-trip. If the URL doesn't match
// the pattern (e.g. MediaWiki returned the original because requested width
// >= original), fall back to the original — gnome-shell will scale.
function _resizeMediaWikiThumb(thumbUrl, targetWidth) {
    const m = thumbUrl.match(/^(.+\/thumb\/[^/]+\/[^/]+\/[^/]+\/)\d+px-(.+)$/);
    if (!m)
        return thumbUrl;
    return `${m[1]}${targetWidth}px-${m[2]}`;
}

export const id = 'wikimedia';
export const name = 'Wikimedia Commons';
export const requiresApiKey = false;
export const attributionRequired = true;
export const archiveSupported = true;
// Publishes one dated image per day, so a newer one can appear mid-day.
export const dailyFeed = true;

export async function fetchAvailable({resolution, count, session, signal}) {
    const dims = resolutionDims(resolution);
    const target = Math.max(1, count | 0 || 1);
    const out = [];
    let day = GLib.DateTime.new_now_local();

    for (let i = 0; i < MAX_DAY_LOOKUPS && out.length < target; i++) {
        // The per-day catches below would otherwise retry every remaining day.
        signal?.set_error_if_cancelled();
        const iso = _yyyymmdd(day);
        day = day.add_days(-1);

        let fileName;
        try {
            fileName = await _expandPotdTemplate(session, signal, iso);
        } catch (e) {
            log(`[daily-canvas/wikimedia] template ${iso}: ${e.message}`);
            continue;
        }
        if (!fileName) {
            log(`[daily-canvas/wikimedia] template ${iso}: empty (no POTD?)`);
            continue;
        }

        let info;
        try {
            // Request iiurlwidth=THUMB_WIDTH for the archive grid; the
            // wallpaper-sized URL is derived from `info.thumburl` below
            // by string substitution.
            info = await _imageinfo(session, signal, fileName, THUMB_WIDTH);
        } catch (e) {
            log(`[daily-canvas/wikimedia] imageinfo ${fileName}: ${e.message}`);
            continue;
        }
        if (!info) {
            log(`[daily-canvas/wikimedia] imageinfo ${fileName}: null page`);
            continue;
        }
        if (!ALLOWED_MIME.has(info.mime)) {
            log(`[daily-canvas/wikimedia] imageinfo ${fileName}: skipped mime ${info.mime}`);
            continue;
        }
        if (!info.width || !info.height) {
            log(`[daily-canvas/wikimedia] imageinfo ${fileName}: missing dims`);
            continue;
        }

        const meta = info.extmetadata ?? {};
        const artist = _stripHtml(meta.Artist?.value);
        const license = (meta.LicenseShortName?.value || '').trim();
        const objectName = _stripQuickStatements(_stripHtml(meta.ObjectName?.value)) || fileName;

        // Wallpaper-sized URL: MediaWiki gives us a thumb at THUMB_WIDTH; we
        // synthesize the user-resolution variant from it. Falls back to the
        // original if the URL doesn't match the thumb pattern.
        const wallpaperUrl = info.thumburl
            ? _resizeMediaWikiThumb(info.thumburl, dims.width)
            : info.url;

        out.push(makeEntry({
            source: id,
            sourceId: fileName,
            startdate: iso.replaceAll('-', ''),
            title: objectName,
            attribution: artist ? `Photo by ${artist}` : 'Wikimedia Commons',
            attributionLink: info.descriptionurl
                || `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(fileName)}`,
            licenseLabel: license,
            url: wallpaperUrl,
            thumbUrl: info.thumburl || info.url,
            width: info.width,
            height: info.height,
        }));
    }

    return out;
}
